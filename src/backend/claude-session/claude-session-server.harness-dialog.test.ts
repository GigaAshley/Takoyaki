// WaitingBubble's other dialogs: the probe carries any non-permission dialog
// (the usage-limit menu, or one with no bubble) and dialog_answer picks "stop
// and wait" (only on the same menu) or sends Escape (only while a dialog the
// app reads is still open).

import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../utils/logger.js", () => {
  const makeLogger = () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  });
  const systemLogger = makeLogger();
  return {
    sshLogger: makeLogger(),
    authLogger: makeLogger(),
    databaseLogger: makeLogger(),
    apiLogger: makeLogger(),
    systemLogger,
    fileLogger: makeLogger(),
    statsLogger: makeLogger(),
    tunnelLogger: makeLogger(),
    dashboardLogger: makeLogger(),
    guacLogger: makeLogger(),
    versionLogger: makeLogger(),
    logger: systemLogger,
    setGlobalLogLevel: vi.fn(),
    getGlobalLogLevel: vi.fn(() => "info"),
  };
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  __resetPermissionAnswerStateForTests,
  __applyInputMessageForTests,
  applyDialogAnswer,
  applyPermissionProbe,
} from "./claude-session-server.js";
import { parseHarnessDialogScreen } from "./harness-dialog-screen.js";
import { sshLogger } from "../utils/logger.js";

const fixture = (name: string) =>
  readFileSync(join(__dirname, "__fixtures__", name), "utf8");
const LIMIT = fixture("harness-dialog-usage-limit-synthetic.txt");
const MODEL = fixture("harness-dialog-model.txt");
const IDLE = fixture("harness-dialog-idle.txt");
const PERMISSION = fixture("permission-prompt-dangerous-rm-countdown.txt");
const LIMIT_FP = parseHarnessDialogScreen(LIMIT)!.fingerprint;
const MODEL_FP = parseHarnessDialogScreen(MODEL)!.fingerprint;
const fakeConn = {};
const base = { sshConn: fakeConn, currentTmuxSession: "legit-session", currentHostId: 1 };

/** exec mock: capture returns `screen`; the send command answers "sent". */
function paneShowing(screen: string) {
  return vi.fn(async (_conn: unknown, cmd: string) =>
    cmd.startsWith("tmux capture-pane") ? screen : "sent\n",
  );
}

afterEach(() => {
  vi.clearAllMocks();
  __resetPermissionAnswerStateForTests();
});

describe("applyPermissionProbe — other dialogs", () => {
  it("carries the usage-limit menu as dialog, with no prompt", async () => {
    const frame = await applyPermissionProbe({ ...base, execCommand: paneShowing(LIMIT) });
    expect(frame.prompt).toBeNull();
    expect(frame.dialog).toMatchObject({ kind: "usage_limit", limit: "weekly limit", stopKey: "1" });
  });

  it("carries an unknown dialog's text and logs it once per pane", async () => {
    const exec = paneShowing(MODEL);
    const first = await applyPermissionProbe({ ...base, execCommand: exec });
    await applyPermissionProbe({ ...base, execCommand: exec });
    expect(first.dialog?.kind).toBe("unknown");
    const logged = vi
      .mocked(sshLogger.info)
      .mock.calls.filter((c) => (c[1] as { operation?: string })?.operation === "harness_dialog_unknown");
    expect(logged).toHaveLength(1);
    expect((logged[0]![1] as { text: string }).text).toContain("Select model");
  });

  it("leaves dialog null for a permission prompt and for the idle screen", async () => {
    const p = await applyPermissionProbe({ ...base, execCommand: paneShowing(PERMISSION) });
    expect(p.prompt).not.toBeNull();
    expect(p.dialog).toBeNull();
    const idle = await applyPermissionProbe({ ...base, execCommand: paneShowing(IDLE) });
    expect(idle.dialog).toBeNull();
  });
});

describe("applyDialogAnswer", () => {
  it("stop: types the stop option's digit when the same menu is on screen", async () => {
    const exec = paneShowing(LIMIT);
    const frame = await applyDialogAnswer({ ...base, execCommand: exec, action: "stop", fingerprint: LIMIT_FP });
    expect(frame).toEqual({ type: "dialog_answer_result", action: "stop", fingerprint: LIMIT_FP, status: "sent" });
    const send = exec.mock.calls.find((c) => c[1].includes("send-keys"))![1];
    expect(send).toContain("tmux send-keys -t 'legit-session' 1 &&");
  });

  it("stop: sends nothing when the menu changed or closed", async () => {
    const exec = paneShowing(IDLE);
    const frame = await applyDialogAnswer({ ...base, execCommand: exec, action: "stop", fingerprint: LIMIT_FP });
    expect(frame?.status).toBe("gone");
    expect(exec.mock.calls.some((c) => c[1].includes("send-keys"))).toBe(false);
  });

  it("stop: refuses on a dialog that isn't the usage-limit menu", async () => {
    const exec = paneShowing(MODEL);
    const frame = await applyDialogAnswer({ ...base, execCommand: exec, action: "stop", fingerprint: MODEL_FP });
    expect(frame?.status).toBe("gone");
    expect(exec.mock.calls.some((c) => c[1].includes("send-keys"))).toBe(false);
  });

  it("dismiss: sends Escape while a dialog is open, even if its text moved on", async () => {
    const exec = paneShowing(MODEL);
    const frame = await applyDialogAnswer({ ...base, execCommand: exec, action: "dismiss", fingerprint: "stale" });
    expect(frame?.status).toBe("sent");
    expect(exec.mock.calls.find((c) => c[1].includes("send-keys"))![1]).toContain("send-keys -t 'legit-session' Escape");
  });

  it("dismiss: an unrecognised screen that isn't the idle box still gets Escape", async () => {
    const odd = ["agent output", "   Something unusual", "   1. this", "   2. that"].join("\n");
    const exec = paneShowing(odd);
    const frame = await applyDialogAnswer({ ...base, execCommand: exec, action: "dismiss", fingerprint: "x" });
    expect(frame?.status).toBe("sent");
  });

  it("probe: an unrecognised screen comes back as a dialog with its text", async () => {
    const odd = ["agent output", "   Something unusual", "   1. this"].join("\n");
    const frame = await applyPermissionProbe({ ...base, execCommand: paneShowing(odd) });
    expect(frame.dialog?.kind).toBe("unknown");
  });

  it("dismiss: never sends Escape into the idle box or a permission prompt", async () => {
    for (const screen of [IDLE, PERMISSION]) {
      const exec = paneShowing(screen);
      const frame = await applyDialogAnswer({ ...base, execCommand: exec, action: "dismiss", fingerprint: MODEL_FP });
      expect(frame?.status).toBe("gone");
      expect(exec.mock.calls.some((c) => c[1].includes("send-keys"))).toBe(false);
    }
  });

  it("drops a second click on the same dialog within the dedup window", async () => {
    const exec = paneShowing(MODEL);
    const a = applyDialogAnswer({ ...base, execCommand: exec, action: "dismiss", fingerprint: MODEL_FP });
    const b = applyDialogAnswer({ ...base, execCommand: exec, action: "dismiss", fingerprint: MODEL_FP });
    expect((await a)?.status).toBe("sent");
    // Reported as sent: the first click's Escape went, the dialog isn't "closed".
    expect((await b)?.status).toBe("sent");
    expect(exec.mock.calls.filter((c) => c[1].includes("send-keys"))).toHaveLength(1);
  });

  it("reports error when the pane is in copy mode", async () => {
    const exec = vi.fn(async (_c: unknown, cmd: string) => (cmd.startsWith("tmux capture-pane") ? MODEL : "in_mode\n"));
    const frame = await applyDialogAnswer({ ...base, execCommand: exec, action: "dismiss", fingerprint: MODEL_FP });
    expect(frame?.status).toBe("error");
  });

  it("ignores malformed frames", async () => {
    const exec = paneShowing(MODEL);
    expect(await applyDialogAnswer({ ...base, execCommand: exec, action: "upgrade", fingerprint: MODEL_FP })).toBeNull();
    expect(await applyDialogAnswer({ ...base, execCommand: exec, action: "dismiss", fingerprint: "" })).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("send path — refuses while a dialog is open on the pane", () => {
  it("types nothing and tells the client why, keeping its words", async () => {
    const exec = vi.fn(async () => "");
    const wsSend = vi.fn();
    await __applyInputMessageForTests({
      ...base,
      execCommand: exec,
      data: "2 more things\r",
      messageQueueItemId: "mq-1",
      wsSend,
      dialogProbe: async () => true,
    });
    expect(exec).not.toHaveBeenCalled();
    expect(wsSend).toHaveBeenCalledWith(
      expect.objectContaining({ type: "send_keys_error", mqid: "mq-1", reason: "dialog_open" }),
    );
  });

  it("goes ahead when no dialog is open, or when the check fails", async () => {
    for (const answer of [false, null]) {
      const exec = vi.fn(async () => "");
      await __applyInputMessageForTests({
        ...base,
        execCommand: exec,
        data: "hello\r",
        messageQueueItemId: "mq-2",
        wsSend: vi.fn(),
        dialogProbe: async () => answer,
      });
      expect(exec.mock.calls.some((c) => String(c[1]).includes("send-keys"))).toBe(true);
    }
  });
});
