/**
 * doors/machine-setup.ts — points a machine at its door once the door is open.
 *
 * Runs on the machine over the door's own connection, as the entry's login:
 *
 *   - writes the door address to ~/fleet/host/door (the service command
 *     sends through it);
 *   - points every relay account on this instance's relay that an agent
 *     there holds (relay.json and any other account file in an identity
 *     folder, live or archived) at the door, and the receiver's cached copy
 *     of the address with it; accounts on another relay are left alone;
 *   - removes the old service pass (~/fleet/host/service-credential), which
 *     nothing reads any more.
 *
 * Idempotent: a machine already pointed at its door is left as it is.
 */
import type { Client } from "ssh2";
import { createSemaphoredExecChannel } from "../ssh/semaphored-exec-channel.js";
import { getHostSemaphore } from "../ssh/host-semaphore-registry.js";
import { systemLogger } from "../utils/logger.js";
import { DOOR_ADDRESS, type DoorHost } from "./door-manager.js";

const SETUP_TIMEOUT_MS = 60_000;
const DONE_MARK = "__DOOR_SETUP_OK__";

/** The setup script, run with `python3 - <door address> <relay server name>`. */
export const SETUP_SCRIPT = String.raw`
import glob, json, os, sys
door, server = sys.argv[1], sys.argv[2]
home = os.path.expanduser("~")
host_dir = os.path.join(home, "fleet", "host")
os.makedirs(host_dir, exist_ok=True)

def write(path, text, mode=None):
    tmp = path + ".door-new"
    with open(tmp, "w") as f:
        f.write(text)
    if mode is not None:
        os.chmod(tmp, mode)
    os.replace(tmp, path)

door_file = os.path.join(host_dir, "door")
try:
    current = open(door_file).read().strip()
except OSError:
    current = None
if current != door:
    write(door_file, door + "\n", 0o644)
try:
    os.remove(os.path.join(host_dir, "service-credential"))
except OSError:
    pass

def at_door(base):
    i = base.find("/_matrix/")
    return door + (base[i:] if i >= 0 else "/_matrix/client/v3")

moved = 0
for root in ("identities", "identities-archive"):
    for path in glob.glob(os.path.join(home, "fleet", root, "*", "*.json")) + glob.glob(os.path.join(home, "fleet", root, "*", "*", "*.json")):
        try:
            with open(path) as f:
                creds = json.load(f)
        except (OSError, ValueError):
            continue
        if not isinstance(creds, dict):
            continue
        base, user = creds.get("base"), creds.get("user_id")
        if not isinstance(base, str) or not isinstance(user, str) or "/_matrix/" not in base:
            continue
        if user.split(":", 1)[-1] != server:
            continue
        new = at_door(base)
        if new != base:
            creds["base"] = new
            write(path, json.dumps(creds, indent=2) + "\n", os.stat(path).st_mode & 0o777)
            moved += 1
        stem = os.path.basename(path)[:-5]
        state = os.path.join(os.path.dirname(path), stem + "-state", "base")
        if os.path.isfile(state):
            try:
                cached = open(state).read().strip()
            except OSError:
                cached = None
            if cached != new:
                write(state, new, os.stat(state).st_mode & 0o777)
print("${DONE_MARK} moved=%d" % moved)
`;

export async function setUpMachine(client: Client, host: DoorHost, relayServerName: string | null): Promise<void> {
  if (!relayServerName) throw new Error("the relay's server name isn't known yet");
  const channel = createSemaphoredExecChannel({
    client,
    hostId: host.id,
    subsystem: "doors_setup",
    defaultTimeoutMs: SETUP_TIMEOUT_MS,
    semaphore: getHostSemaphore(host.id),
  });
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const out = await channel.exec(`python3 - ${quote(DOOR_ADDRESS)} ${quote(relayServerName)}`, Buffer.from(SETUP_SCRIPT), {
    acquireTimeoutMs: SETUP_TIMEOUT_MS,
  });
  const line = String(out ?? "")
    .split("\n")
    .find((l) => l.startsWith(DONE_MARK));
  if (!line) throw new Error(`setup didn't finish: ${String(out ?? "").slice(-300)}`);
  const moved = Number(/moved=(\d+)/.exec(line)?.[1] ?? 0);
  if (moved > 0) {
    systemLogger.info("doors: pointed a machine's relay accounts at its door", {
      operation: "door_setup_moved_accounts",
      entryId: host.id,
      host: host.name,
      moved,
    });
  }
}
