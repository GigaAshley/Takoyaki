/**
 * Double-send: the watchdog must never re-type a message that landed.
 *
 *   • Reserve-before-typing — an idle agent's echo can arrive before the
 *     Enter exec returns; it must still clear the send's watch.
 *   • Order is kept — a reserved send's slot stays where it was, so the next
 *     send's echo can't clear the wrong watch.
 *   • Transcript check — the full re-send runs only when the transcript says
 *     the message isn't there.
 *   • The whole send path, with the echo delivered during the Enter exec.
 */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";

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

import {
  armPvSendWatchdog,
  clearPvSendWatchdog,
  notifyMatched,
  reservePvSendWatchdog,
  __resetPvSendWatchdogForTests,
  FULL_RESEND_MS,
  GIVE_UP_MS,
  LANDED_PLACEHOLDER_MS,
} from "./pv-send-watchdog.js";
import { __applyInputMessageForTests } from "./claude-session-server.js";
import { transcriptHasMessage, checkMessageLanded, isCheckableBody, sessionFileSize } from "./transcript-landed-check.js";

const SESSION = "sess-A";
const TARGET = "agent-pane";

function arm(mqid: string, exec: Mock, wsSend: Mock, landedCheck?: () => Promise<boolean | null>) {
  armPvSendWatchdog({ sessionId: SESSION, mqid, body: `body-${mqid}`, execCommand: exec, tmuxTarget: TARGET, wsSend, landedCheck });
}
const typedBody = (exec: Mock, body: string) =>
  exec.mock.calls.some((c) => String(c[c.length - 1]).includes(body) && String(c[c.length - 1]).includes("send-keys -l"));

describe("pv-send-watchdog — reserve before typing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetPvSendWatchdogForTests();
  });
  afterEach(() => {
    __resetPvSendWatchdogForTests();
    vi.useRealTimers();
  });

  it("an echo that arrives before the arm clears the send: nothing is retried or re-sent", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "m1" });
    notifyMatched(SESSION); // the agent took it at once
    arm("m1", exec, wsSend);
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    expect(exec).not.toHaveBeenCalled();
    expect(wsSend).not.toHaveBeenCalled();
  });

  it("an echo after the arm still clears it, as before", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "m1" });
    arm("m1", exec, wsSend);
    await vi.advanceTimersByTimeAsync(100);
    notifyMatched(SESSION);
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    expect(exec).not.toHaveBeenCalled();
    expect(wsSend).not.toHaveBeenCalled();
  });

  it("a reserved slot keeps its place: the next send's echo never clears the wrong one", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "first" });
    notifyMatched(SESSION); // first's echo, before its arm
    arm("first", exec, wsSend);
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "second" });
    arm("second", exec, wsSend);
    notifyMatched(SESSION); // second's echo
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    expect(exec).not.toHaveBeenCalled();
    expect(wsSend).not.toHaveBeenCalled();
  });

  it("two reserved sends, armed in order, each cleared by its own echo", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "a" });
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "b" });
    arm("a", exec, wsSend);
    arm("b", exec, wsSend);
    notifyMatched(SESSION);
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    // Only "b" is still unmatched: it runs its full course.
    expect(typedBody(exec, "body-a")).toBe(false);
    expect(typedBody(exec, "body-b")).toBe(true);
    expect(wsSend).toHaveBeenCalledWith(expect.objectContaining({ type: "paste_send_failed", mqid: "b" }));
  });

  it("a cleared reservation (typing failed) doesn't swallow the next send's echo", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "failed" });
    clearPvSendWatchdog("failed");
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "next" });
    arm("next", exec, wsSend);
    notifyMatched(SESSION);
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("pv-send-watchdog — transcript check before the full re-send", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetPvSendWatchdogForTests();
  });
  afterEach(() => {
    __resetPvSendWatchdogForTests();
    vi.useRealTimers();
  });

  it("message already in the transcript: no re-send and no 'not sent'", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    const landedCheck = vi.fn().mockResolvedValue(true);
    arm("m1", exec, wsSend, landedCheck);
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    expect(landedCheck).toHaveBeenCalledTimes(1);
    expect(typedBody(exec, "body-m1")).toBe(false);
    expect(wsSend).not.toHaveBeenCalled();
  });

  it("after a landed message, the next send is still covered by its own transcript check", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    arm("m1", exec, wsSend, vi.fn().mockResolvedValue(true));
    await vi.advanceTimersByTimeAsync(FULL_RESEND_MS + 100);
    arm("m2", exec, wsSend, vi.fn().mockResolvedValue(true));
    notifyMatched(SESSION, "m2-echo"); // taken by m1's waiting slot
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    expect(typedBody(exec, "body-m2")).toBe(false);
    expect(wsSend).not.toHaveBeenCalled();
  });

  it("check failed: no re-send (never risk a duplicate); gives up as 'not sent'", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    arm("m1", exec, wsSend, vi.fn().mockResolvedValue(null));
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    expect(typedBody(exec, "body-m1")).toBe(false);
    expect(wsSend).toHaveBeenCalledWith(expect.objectContaining({ type: "paste_send_failed", mqid: "m1" }));
  });

  it("a check that throws counts as failed", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    arm("m1", exec, wsSend, vi.fn().mockRejectedValue(new Error("ssh down")));
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    expect(typedBody(exec, "body-m1")).toBe(false);
  });

  it("message not in the transcript: the re-send goes ahead", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    arm("m1", exec, wsSend, vi.fn().mockResolvedValue(false));
    await vi.advanceTimersByTimeAsync(FULL_RESEND_MS + 100);
    expect(typedBody(exec, "body-m1")).toBe(true);
  });
});

describe("pv-send-watchdog — echoes counted once, late echoes, repeat reserve", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetPvSendWatchdogForTests();
  });
  afterEach(() => {
    __resetPvSendWatchdogForTests();
    vi.useRealTimers();
  });

  it("the same line seen by two tabs takes one slot, not two", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "a" });
    arm("a", exec, wsSend);
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "b" });
    notifyMatched(SESSION, "line-1"); // tab 1: a's echo
    notifyMatched(SESSION, "line-1"); // tab 2: the same line
    arm("b", exec, wsSend, vi.fn().mockResolvedValue(false));
    await vi.advanceTimersByTimeAsync(FULL_RESEND_MS + 100);
    // b is still watched — its echo hasn't come — so it gets its recovery.
    expect(typedBody(exec, "body-b")).toBe(true);
  });

  it("a landed message's late echo is taken by its own slot, not the next send's", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    arm("a", exec, wsSend, vi.fn().mockResolvedValue(true));
    await vi.advanceTimersByTimeAsync(FULL_RESEND_MS + 100); // check: a landed
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "b" });
    notifyMatched(SESSION, "a-late-echo");
    arm("b", exec, wsSend, vi.fn().mockResolvedValue(false));
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    // b was never matched, so its watch ran: re-sent, then "not sent".
    expect(typedBody(exec, "body-b")).toBe(true);
    expect(wsSend).toHaveBeenCalledWith(expect.objectContaining({ type: "paste_send_failed", mqid: "b" }));
    expect(typedBody(exec, "body-a")).toBe(false);
  });

  it("a landed message's slot leaves the line after a while", async () => {
    const exec = vi.fn().mockResolvedValue("");
    const wsSend = vi.fn();
    arm("a", exec, wsSend, vi.fn().mockResolvedValue(true));
    await vi.advanceTimersByTimeAsync(FULL_RESEND_MS + LANDED_PLACEHOLDER_MS + 100);
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "b" });
    arm("b", exec, wsSend);
    notifyMatched(SESSION, "b-echo");
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    // b's echo cleared b: nothing of b was retried or re-sent.
    expect(typedBody(exec, "body-b")).toBe(false);
    expect(exec.mock.calls.filter((c) => /Enter$/.test(String(c[0])))).toHaveLength(1); // a's own retry only
    expect(wsSend).not.toHaveBeenCalled();
  });

  it("reserving a known mqid reports false", () => {
    expect(reservePvSendWatchdog({ sessionId: SESSION, mqid: "a" })).toBe(true);
    expect(reservePvSendWatchdog({ sessionId: SESSION, mqid: "a" })).toBe(false);
  });
});

describe("transcriptHasMessage", () => {
  const BODY =
    "Hey, can you look at the app chip?\n\n📎 image.png (69.6 KB, image/png) → `/home/ubuntu/pretty-view-uploads/2026-12-10/101246-image.png`\n   uploaded 2026-12-10T10:12:46\n";
  const userTurn = (content: unknown, ts = "2026-12-10T10:12:47.476Z") =>
    JSON.stringify({ type: "user", timestamp: ts, message: { role: "user", content } });

  it("finds an idle agent's user turn (trailing whitespace differs)", () => {
    expect(transcriptHasMessage([userTurn(BODY.trimEnd())], BODY)).toBe(true);
  });

  it("finds a busy agent's queue enqueue and queued_command", () => {
    const enqueue = JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "2026-12-10T10:12:47.5Z", content: BODY });
    const queued = JSON.stringify({ type: "attachment", timestamp: "2026-12-10T10:12:47.5Z", attachment: { type: "queued_command", prompt: BODY } });
    expect(transcriptHasMessage([enqueue], BODY)).toBe(true);
    expect(transcriptHasMessage([queued], BODY)).toBe(true);
  });

  it("matches across the compose path's zero-width spaces and an inlined image", () => {
    const sent = "see <​div> here `/home/u/pretty-view-uploads/x/shot.png`";
    expect(transcriptHasMessage([userTurn([{ type: "text", text: "see <div> here [Image #1]" }])], sent)).toBe(true);
  });

  it("matches with punctuation after an image path", () => {
    expect(transcriptHasMessage([userTurn("see [Image #1].")], "see `/x/shot.png`.")).toBe(true);
  });

  it("can't check slash commands, shell input, or image-only bodies", () => {
    expect(isCheckableBody("/notify-me")).toBe(false);
    expect(isCheckableBody("!ls")).toBe(false);
    expect(isCheckableBody("`/home/u/pretty-view-uploads/x/shot.png`")).toBe(false);
    expect(isCheckableBody("/home/u/pretty-view-uploads/x/shot.png and this")).toBe(true);
    expect(isCheckableBody("yes")).toBe(true);
  });

  it("ignores tool results, meta turns, other text, and a cut-off first line", () => {
    const lines = [
      '"timestamp":"2026-12-10T10:12:47Z","content":"thumbs up"}',
      userTurn([{ type: "tool_result", tool_use_id: "t", content: "thumbs up" }]),
      JSON.stringify({ type: "user", isMeta: true, timestamp: "2026-12-10T10:12:47Z", message: { content: "thumbs up" } }),
      userTurn("thumbs up please"),
    ];
    expect(transcriptHasMessage(lines, "thumbs up")).toBe(false);
  });

  it("checkMessageLanded reads only what came after the send's starting point", async () => {
    const OK = "__landed_check_ok__";
    const call = (out: string | Error, fromByte: number | null = 1234, body = BODY) =>
      checkMessageLanded({
        exec: out instanceof Error ? vi.fn().mockRejectedValue(out) : vi.fn().mockResolvedValue(out),
        sessionFile: "/h/s.jsonl",
        body,
        fromByte,
      });
    await expect(call(`${userTurn(BODY)}\n\n${OK}\n`)).resolves.toBe(true);
    await expect(call(`\n${OK}\n`)).resolves.toBe(false); // read fine, nothing new
    await expect(call("")).resolves.toBeNull(); // unreadable
    await expect(call(new Error("ssh down"))).resolves.toBeNull();
    await expect(call(`${userTurn(BODY)}\n${OK}\n`, null)).resolves.toBeNull(); // no starting point
    await expect(call(`\n${OK}\n`, 1234, "/notify-me")).resolves.toBeNull();
    const exec = vi.fn().mockResolvedValue(`\n${OK}\n`);
    await checkMessageLanded({ exec, sessionFile: "/h/s.jsonl", body: BODY, fromByte: 1234 });
    expect(String(exec.mock.calls[0][0])).toContain("tail -c +1235 '/h/s.jsonl'");
  });

  it("sessionFileSize: the byte count, or null", async () => {
    await expect(sessionFileSize(vi.fn().mockResolvedValue("4096\n"), "/h/s.jsonl")).resolves.toBe(4096);
    await expect(sessionFileSize(vi.fn().mockResolvedValue(""), "/h/s.jsonl")).resolves.toBeNull();
    await expect(sessionFileSize(vi.fn().mockRejectedValue(new Error("x")), "/h/s.jsonl")).resolves.toBeNull();
  });
});

describe("send path — the echo arrives while the Enter exec is still running", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetPvSendWatchdogForTests();
  });
  afterEach(() => {
    __resetPvSendWatchdogForTests();
    vi.useRealTimers();
  });

  it("the message is typed once", async () => {
    const BODY = "yes, go ahead";
    const exec = vi.fn(async (_conn: unknown, cmd: string) => {
      // The idle agent takes the message and the tail delivers the echo
      // before the Enter exec returns.
      if (/send-keys -t '[^']+' Enter$/.test(cmd)) notifyMatched(SESSION);
      return "";
    });
    const done = __applyInputMessageForTests({
      sshConn: {},
      currentTmuxSession: TARGET,
      currentHostId: 1,
      execCommand: exec,
      data: `${BODY}\r`,
      messageQueueItemId: "pv-optim-1-abcdefgh",
      sessionId: SESSION,
      wsSend: vi.fn(),
      armWatchdog: armPvSendWatchdog,
      reserveWatchdog: reservePvSendWatchdog,
      clearWatchdog: clearPvSendWatchdog,
      sessionFile: "/h/s.jsonl",
    });
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    const typed = exec.mock.calls.filter((c) => String(c[1]).includes("send-keys -l") && String(c[1]).includes(BODY));
    expect(typed).toHaveLength(1);
    // No retry Enter either: only the one Enter of the send itself.
    expect(exec.mock.calls.filter((c) => /Enter$/.test(String(c[1])))).toHaveLength(1);
  });

  it("echo lost entirely: the transcript (read from before the Enter) stops the re-send", async () => {
    const BODY = "yes, go ahead";
    const order: string[] = [];
    const exec = vi.fn(async (_conn: unknown, cmd: string) => {
      if (cmd.startsWith("wc -c")) {
        order.push("size");
        return "500\n";
      }
      if (/Enter$/.test(cmd)) order.push("enter");
      if (cmd.includes("tail -c +501")) {
        return `${JSON.stringify({ type: "user", timestamp: "2026-12-10T10:12:47Z", message: { content: BODY } })}\n\n__landed_check_ok__\n`;
      }
      return "";
    });
    const wsSend = vi.fn();
    const done = __applyInputMessageForTests({
      sshConn: {},
      currentTmuxSession: TARGET,
      currentHostId: 1,
      execCommand: exec,
      data: `${BODY}\r`,
      messageQueueItemId: "pv-optim-3-abcdefgh",
      sessionId: SESSION,
      wsSend,
      armWatchdog: armPvSendWatchdog,
      reserveWatchdog: reservePvSendWatchdog,
      clearWatchdog: clearPvSendWatchdog,
      sessionFile: "/h/s.jsonl",
    });
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    expect(order.slice(0, 2)).toEqual(["size", "enter"]);
    const typed = exec.mock.calls.filter((c) => String(c[1]).includes("send-keys -l") && String(c[1]).includes(BODY));
    expect(typed).toHaveLength(1);
    expect(wsSend).not.toHaveBeenCalledWith(expect.objectContaining({ type: "paste_send_failed" }));
  });

  it("typing fails: the reservation is released", async () => {
    const exec = vi.fn().mockRejectedValue(new Error("ssh down"));
    const wsSend = vi.fn();
    const done = __applyInputMessageForTests({
      sshConn: {},
      currentTmuxSession: TARGET,
      currentHostId: 1,
      execCommand: exec,
      data: "hello\r",
      messageQueueItemId: "pv-optim-2-abcdefgh",
      sessionId: SESSION,
      wsSend,
      armWatchdog: armPvSendWatchdog,
      reserveWatchdog: reservePvSendWatchdog,
      clearWatchdog: clearPvSendWatchdog,
    });
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    expect(wsSend).toHaveBeenCalledWith(expect.objectContaining({ type: "send_keys_error" }));
    // The next send's echo clears the next send, not the dead reservation.
    const exec2 = vi.fn().mockResolvedValue("");
    reservePvSendWatchdog({ sessionId: SESSION, mqid: "next" });
    arm("next", exec2, vi.fn());
    notifyMatched(SESSION);
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS + 1000);
    expect(exec2).not.toHaveBeenCalled();
  });
});
