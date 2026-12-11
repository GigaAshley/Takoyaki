"""Tests for the wake-up scheduler stopping cleanly.

The ambient-monitor stops its children when the agent's helpers are swapped for new code or its
harness goes away. A stop must never land between announcing a fire and recording it (the fire
would be lost or repeated), so a pass runs with the stop held; asleep between passes, the
scheduler stops at once.

Run: python3 -m unittest substrate/scripts/tests/test_wakeup_stop.py
"""

import importlib.util
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "wakeup-scheduler.py")
_spec = importlib.util.spec_from_file_location("wakeup_scheduler_stop", SCRIPT)
eng = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(eng)


class StopHolding(unittest.TestCase):
    def setUp(self):
        eng._stop_held[0] = False
        eng._stop_asked[0] = False

    def tearDown(self):
        eng._stop_held[0] = False
        eng._stop_asked[0] = False

    def test_stop_while_not_held_exits_at_once(self):
        with self.assertRaises(SystemExit):
            eng._on_stop(signal.SIGTERM, None)

    def test_stop_while_held_waits_for_the_hold_to_end(self):
        eng._hold_stop(True)
        eng._on_stop(signal.SIGTERM, None)          # no exit mid-pass
        self.assertTrue(eng._stop_asked[0])
        with self.assertRaises(SystemExit):
            eng._hold_stop(False)

    def test_hold_released_with_no_stop_carries_on(self):
        eng._hold_stop(True)
        eng._hold_stop(False)                       # no exit

    def test_main_loop_holds_the_stop_around_each_pass(self):
        with open(SCRIPT) as f:
            src = f.read()
        loop = src[src.index("    while True:\n        exit_if_orphaned()"):]
        self.assertRegex(loop, r"exit_if_orphaned\(\)\n        _hold_stop\(True\)")
        self.assertRegex(loop, r"_hold_stop\(False\)\n        wait_for_next_pass\(")

    def test_early_sensor_delivery_holds_the_stop(self):
        with open(SCRIPT) as f:
            src = f.read()
        wait = src[src.index("    def wait_for_next_pass"):src.index("    while True:\n        exit_if_orphaned()")]
        self.assertRegex(wait, r"exit_if_orphaned\(\)\n            _hold_stop\(True\)")
        self.assertIn("            _hold_stop(False)\n", wait)


class StopWhileAsleep(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.ident = os.path.join(self.root, "alice")
        os.makedirs(os.path.join(self.ident, "wakeups", "tick", ".state"))
        with open(os.path.join(self.ident, "alice.md"), "w") as f:
            f.write("---\nroles: []\n---\n")
        with open(os.path.join(self.ident, "wakeups", "tick", "wakeup.json"), "w") as f:
            f.write('{"name": "tick", "enabled": true, "schedule": {"type": "interval", "every": "1h"},'
                    ' "instruction": "check"}')

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_sigterm_between_passes_exits_cleanly(self):
        env = dict(os.environ, AMBIENT_MONITOR_HARNESS_PID=str(os.getpid()))
        p = subprocess.Popen([sys.executable, SCRIPT, self.ident], env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            time.sleep(1.5)                          # first pass done, asleep until the next
            if p.poll() is not None:
                self.fail("scheduler exited on its own: %r" % (p.stderr.read(),))
            t0 = time.time()
            p.send_signal(signal.SIGTERM)
            rc = p.wait(timeout=5)
            self.assertEqual(rc, 0)
            self.assertLess(time.time() - t0, 3)
        finally:
            if p.poll() is None:
                p.kill()
                p.wait()
            p.stdout.close()
            p.stderr.close()


if __name__ == "__main__":
    unittest.main()
