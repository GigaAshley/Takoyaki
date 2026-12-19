import { KEY_CHANGED_MESSAGE, isHostKeyRejection } from "../host-trust/verify.js";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import ssh2Pkg, {
  type Client as SSHClientType,
  type ClientChannel,
  type PseudoTtyOptions,
} from "ssh2";
const { Client, utils: ssh2Utils } = ssh2Pkg;
import { SSH_ALGORITHMS } from "../utils/ssh-algorithms.js";
import axios from "axios";
import { getDb } from "../database/db/index.js";
import { hosts, messageQueueItems } from "../database/db/schema.js";
import { eq, and } from "drizzle-orm";
import { sshLogger, authLogger } from "../utils/logger.js";
import { SimpleDBOps } from "../utils/simple-db-ops.js";
import { AuthManager } from "../utils/auth-manager.js";
import { UserCrypto } from "../utils/user-crypto.js";
import { rejectServeSubdomain } from "../utils/ws-origin-guard.js";
import {
  createSocks5Connection,
  type SOCKS5Config,
} from "../utils/socks5-helper.js";
import { SSHAuthManager } from "./auth-manager.js";
import type { ProxyNode } from "../../types/index.js";
import { SSHHostKeyVerifier } from "./host-key-verifier.js";
import { createJumpHostChain } from "./terminal-jump-hosts.js";
import {
  NotYourHostError,
  resolveConnectionRoute,
  withStoredCloudflareRoute,
  type ConnectionRoute,
} from "./connection-route.js";
import { sessionManager } from "./terminal-session-manager.js";
// Phase 50 D-12 — former submit-watchdog import REMOVED. See breadcrumb at
// the former call site (~L780) for the replacement pointer.
import {
  detectTmux,
  attachOrCreateTmuxSession,
  waitForTmuxSession,
  queryPaneCurrentCommand,
} from "./tmux-helper.js";
import { MemoryAgent, performPortKnocking } from "./terminal-auth-helpers.js";
// Phase 111 SKEW-07: WS handshake gate — shared helper + server build-id
// getter (module-load capture per D-16). SERVER_BUILD_ID is read once at
// module load below; the gate runs before any JWT auth work.
import { extractSkewTag } from "../utils/skew-tag.js";
import { getServerBuildId } from "../config/server-build-id.js";

interface ConnectToHostData {
  cols: number;
  rows: number;
  hostConfig: {
    id: number;
    instanceId?: string;
    ip: string;
    port: number;
    username: string;
    password?: string;
    key?: string;
    keyPassword?: string;
    keyType?: string;
    authType?: string;
    credentialId?: number;
    userId?: string;
    forceKeyboardInteractive?: boolean;
    jumpHosts?: Array<{ hostId: number }>;
    useSocks5?: boolean;
    socks5Host?: string;
    socks5Port?: number;
    socks5Username?: string;
    socks5Password?: string;
    socks5ProxyChain?: unknown;
    portKnockSequence?: Array<{
      port: number;
      protocol?: "tcp" | "udp";
      delay?: number;
    }>;
    terminalConfig?: {
      keepaliveInterval?: number;
      keepaliveCountMax?: number;
      [key: string]: unknown;
    };
  };
  initialPath?: string;
  executeCommand?: string;
  // When set, autoTmux will attach to the named session. Combined with
  // tmuxAllowCreate:
  //   allow=true  -> `new-session -A -s <name>` (attach or create; the
  //                  "New Session" dialog uses this).
  //   allow=false -> attach-only. If the session is missing on the host,
  //                  emit `tmux_session_missing` and close, rather than
  //                  spawning a phantom. URL-restored tabs
  //                  (#tab=tmux:host:name) and server-persisted
  //                  open_tabs rehydrations use this so a killed session
  //                  never silently resurrects as an empty pane.
  targetTmuxSession?: string;
  tmuxAllowCreate?: boolean;
}

interface ResizeData {
  cols: number;
  rows: number;
}

interface TOTPResponseData {
  code?: string;
}

interface WebSocketMessage {
  type: string;
  data?: ConnectToHostData | ResizeData | TOTPResponseData | string | unknown;
  code?: string;
  [key: string]: unknown;
}

const authManager = AuthManager.getInstance();
const userCrypto = UserCrypto.getInstance();

// Patch #118 (2026-07-22): defense-in-depth shell-quoting helper used by the
// hybrid pretty-view submit path when it dispatches `tmux send-keys -t <session>
// Enter` over an sshConn.exec channel. tmux session names are already
// constrained client-side by SESSION_NAME_PATTERN (Plan 06-04 T-06-04-01) and
// tmux itself rejects most metacharacters, but wrapping the target in single
// quotes and escaping any embedded single quotes via `'\''` is cheap and
// eliminates any command-injection surface if the client pattern regresses.
// Kept local to this file — no new deps, no new modules.
const shellQuote = (s: string): string =>
  `'${s.replace(/'/g, `'\\''`)}'`;

const userConnections = new Map<string, Set<WebSocket>>();

// Phase 111 SKEW-07: module-load capture of the server build id — parallel
// to D-16 read-once contract. Used by the handshake gate below (Task 2) and
// by sendFrame's outbound piggyback (Task 3).
const SERVER_BUILD_ID = getServerBuildId();

const wss = new WebSocketServer({
  port: 30002,
  // Phase 103 D-08: reject WS upgrades from *.serve.<domain> origins at
  // the handshake layer — WS doesn't do CORS preflight, so this is the WS
  // complement to Plan 02's cors-config.ts reject. No WS ever opens for a
  // rejected origin; existing JWT gate below still applies to accepted ones.
  verifyClient: (info, done) => {
    if (rejectServeSubdomain(info.req)) {
      sshLogger.warn("ws-origin-guard: rejected serve subdomain", {
        operation: "ws_origin_guard_reject",
        origin: info.req.headers.origin,
        wss: "terminal",
      });
      return done(false, 403, "Serve subdomain origin not permitted");
    }
    return done(true);
  },
});

wss.on("connection", async (ws: WebSocket, req) => {
  // Phase 111 SKEW-07: WS handshake gate. Version tag arrives as `?build=<sha>`
  // query param on the upgrade URL. Absence AND mismatch both close with 4409
  // (unlike HTTP lane's D-06 mismatch-only — browsers are the only legit WS
  // clients, so absence is inherently suspicious for WS).
  const clientBuild = extractSkewTag(req);
  if (!clientBuild || clientBuild !== SERVER_BUILD_ID) {
    ws.close(4409, "stale_client");
    return;
  }

  // Phase 111 SKEW-08: sendFrame wraps ws.send with build-id piggyback.
  // D-09: every outbound JSON-envelope message from server → client
  // carries `build:<sha>`. Client's onmessage handler checks parsed.build
  // vs its baked-in CLIENT_BUILD_ID and fires lockSkewedSession on
  // mismatch.
  //
  // Implementation: rather than rewrite ~60 existing ws.send(JSON.stringify(...))
  // call sites individually, we monkey-patch ws.send at connection scope.
  // Every outbound string that parses as a JSON object gets a `build` field
  // injected top-level; anything else (binary/non-JSON) passes through
  // untouched. sendFrame is also exposed as the canonical helper for
  // future callers.
  const originalSend = ws.send.bind(ws);
  const sendFrame = (frame: object): void => {
    try {
      originalSend(JSON.stringify({ ...frame, build: SERVER_BUILD_ID }));
    } catch {
      /* ws mid-close — swallow silently, matches pre-existing send patterns */
    }
  };
  const patchedSend = function (this: WebSocket, data: unknown, ...rest: unknown[]): void {
    if (typeof data === "string" && data.length > 0 && data.charCodeAt(0) === 123 /* { */) {
      try {
        const parsed = JSON.parse(data);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          originalSend(
            JSON.stringify({ ...parsed, build: SERVER_BUILD_ID }),
            ...(rest as []),
          );
          return;
        }
      } catch {
        /* not a JSON object envelope — fall through to raw send */
      }
    }
    originalSend(data as never, ...(rest as []));
  };
  (ws as unknown as { send: typeof patchedSend }).send = patchedSend;
  void sendFrame; // reserved for future direct callers; keeps helper live

  let userId: string | undefined;
  let sessionId: string | undefined;

  try {
    let token: string | undefined;

    const cookieHeader = req.headers.cookie;
    if (cookieHeader) {
      const match = cookieHeader.match(/(?:^|;\s*)jwt=([^;]+)/);
      if (match) token = decodeURIComponent(match[1]);
    }

    if (!token) {
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith("Bearer ")) {
        token = authHeader.slice("Bearer ".length);
      }
    }

    if (!token) {
      const urlObj = new URL(req.url || "", "http://localhost");
      const qp = urlObj.searchParams.get("token");
      if (qp) token = qp;
    }

    if (!token) {
      ws.close(1008, "Authentication required");
      return;
    }

    const payload = await authManager.verifyJWTToken(token);
    if (!payload?.userId || payload.pendingTOTP) {
      ws.close(1008, "Authentication required");
      return;
    }

    userId = payload.userId;
    sessionId = payload.sessionId;
  } catch (error) {
    sshLogger.error(
      "WebSocket JWT verification failed during connection",
      error,
      {
        operation: "websocket_connection_auth_error",
        ip: req.socket.remoteAddress,
      },
    );
    ws.close(1008, "Authentication required");
    return;
  }

  const dataKey = userCrypto.getUserDataKey(userId);
  if (!dataKey) {
    ws.send(
      JSON.stringify({
        type: "error",
        message: "Data locked - re-authenticate with password",
        code: "DATA_LOCKED",
      }),
    );
    ws.close(1008, "Data access required");
    return;
  }

  if (!userConnections.has(userId)) {
    userConnections.set(userId, new Set());
  }
  const userWs = userConnections.get(userId)!;
  userWs.add(ws);
  sshLogger.info("Terminal WebSocket connection established", {
    operation: "terminal_ws_connect",
    sessionId,
    userId,
  });

  let currentSessionId: string | null = null;
  let sshConn: SSHClientType | null = null;
  let sshStream: ClientChannel | null = null;
  let lastJumpClient: SSHClientType | null = null;
  let keyboardInteractiveFinish: ((responses: string[]) => void) | null = null;
  let totpPromptSent = false;
  let totpTimeout: NodeJS.Timeout | null = null;
  let isKeyboardInteractive = false;
  let keyboardInteractiveResponded = false;
  let isConnecting = false;
  let isConnected = false;
  let isCleaningUp = false;
  let cwdPending = false;
  let cwdBuffer = "";
  let isShellInitializing = false;
  let warpgateAuthPromptSent = false;
  let warpgateAuthTimeout: NodeJS.Timeout | null = null;
  let isAwaitingAuthCredentials = false;

  let wsAlive = true;

  ws.on("pong", () => {
    wsAlive = true;
  });

  const wsPingInterval = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      if (!wsAlive) {
        sshLogger.warn(
          "WebSocket pong timeout - terminating zombie connection",
          {
            operation: "ws_pong_timeout",
            userId,
            sessionId: currentSessionId,
          },
        );
        ws.terminate();
        return;
      }
      wsAlive = false;
      ws.ping();
    }
  }, 30000);

  ws.on("close", () => {
    clearInterval(wsPingInterval);
    sshLogger.info("Terminal WebSocket disconnected", {
      operation: "terminal_ws_disconnect",
      sessionId,
      userId,
    });
    const userWs = userConnections.get(userId);
    if (userWs) {
      userWs.delete(ws);
      if (userWs.size === 0) {
        userConnections.delete(userId);
      }
    }

    if (currentSessionId) {
      const session = sessionManager.getSession(currentSessionId);
      if (session?.isConnected) {
        sessionManager.detachWs(currentSessionId);
      } else {
        sessionManager.destroySession(currentSessionId);
        currentSessionId = null;
      }
    }
    cleanupAuthState();
  });

  function resetConnectionState() {
    isConnecting = false;
    isConnected = false;
    isKeyboardInteractive = false;
    keyboardInteractiveResponded = false;
    keyboardInteractiveFinish = null;
    totpPromptSent = false;
    warpgateAuthPromptSent = false;
  }

  ws.on("message", async (msg: RawData) => {
    const currentDataKey = userCrypto.getUserDataKey(userId);
    if (!currentDataKey) {
      ws.send(
        JSON.stringify({
          type: "error",
          message: "Data access expired - please re-authenticate",
          code: "DATA_EXPIRED",
        }),
      );
      ws.close(1008, "Data access expired");
      return;
    }

    let parsed: WebSocketMessage;
    try {
      parsed = JSON.parse(msg.toString()) as WebSocketMessage;
    } catch (e) {
      sshLogger.error("Invalid JSON received", e, {
        operation: "websocket_message_invalid_json",
        userId,
        messageLength: msg.toString().length,
      });
      ws.send(JSON.stringify({ type: "error", message: "Invalid JSON" }));
      return;
    }

    const { type, data } = parsed;

    switch (type) {
      case "connectToHost": {
        const connectData = data as ConnectToHostData;
        if (connectData.hostConfig) {
          connectData.hostConfig.userId = userId;
        }
        handleConnectToHost(connectData).catch((error) => {
          const errMsg =
            error instanceof Error ? error.message : "Unknown error";
          if (
            errMsg.includes("Cannot parse privateKey") &&
            errMsg.includes("no passphrase")
          ) {
            isAwaitingAuthCredentials = true;
            ws.send(
              JSON.stringify({
                type: "passphrase_required",
                message:
                  "The SSH key is encrypted. Please enter the passphrase to unlock it.",
              }),
            );
            return;
          }
          sshLogger.error("Failed to connect to host", error, {
            operation: "ssh_connect",
            userId,
            hostId: connectData.hostConfig?.id,
            ip: connectData.hostConfig?.ip,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Failed to connect to host: " + errMsg,
            }),
          );
        });
        break;
      }

      case "attachSession": {
        const attachData = data as {
          sessionId: string;
          cols: number;
          rows: number;
          tabInstanceId?: string;
        };
        sshLogger.info("Attempting to attach session", {
          operation: "terminal_attach_session",
          sessionId: attachData.sessionId,
          tabInstanceId: attachData.tabInstanceId,
          userId,
          requestedCols: attachData.cols,
          requestedRows: attachData.rows,
        });
        const session = sessionManager.attachWs(
          attachData.sessionId,
          userId,
          ws,
          attachData.tabInstanceId,
        );
        if (session) {
          sshLogger.success("Session attached successfully", {
            operation: "terminal_attach_success",
            sessionId: attachData.sessionId,
            sessionCreatedAt: session.createdAt,
            wasDetached: !!session.lastDetachedAt,
            detachedDuration: session.lastDetachedAt
              ? Date.now() - session.lastDetachedAt
              : 0,
          });
          currentSessionId = attachData.sessionId;
          sshStream = session.sshStream;
          sshConn = session.sshConn;
          isConnecting = false;
          isConnected = true;
          const buffered = sessionManager.getBuffer(session);
          if (buffered) {
            ws.send(JSON.stringify({ type: "data", data: buffered }));
          }
          if (
            attachData.cols !== session.cols ||
            attachData.rows !== session.rows
          ) {
            session.sshStream?.setWindow(
              attachData.rows,
              attachData.cols,
              attachData.rows,
              attachData.cols,
            );
            session.cols = attachData.cols;
            session.rows = attachData.rows;
          }

          ws.send(
            JSON.stringify({
              type: "sessionAttached",
              sessionId: attachData.sessionId,
            }),
          );
          ws.send(
            JSON.stringify({
              type: "connected",
              message: "Session reattached",
            }),
          );
        } else {
          sshLogger.warn(
            "Session attachment failed - will create new connection",
            {
              operation: "terminal_attach_failed",
              sessionId: attachData.sessionId,
              tabInstanceId: attachData.tabInstanceId,
              userId,
              reason: "session_not_found_or_invalid",
            },
          );
          ws.send(
            JSON.stringify({
              type: "sessionExpired",
              sessionId: attachData.sessionId,
            }),
          );
        }
        break;
      }

      case "listSessions": {
        const sessions = sessionManager.getUserSessions(userId);
        ws.send(
          JSON.stringify({
            type: "sessionList",
            sessions: sessions.map((s) => ({
              id: s.id,
              hostId: s.hostId,
              hostName: s.hostName,
              createdAt: s.createdAt,
              lastDetachedAt: s.lastDetachedAt,
              tmuxSessionName: s.tmuxSessionName,
            })),
          }),
        );
        break;
      }

      case "resize": {
        const resizeData = data as ResizeData;
        handleResize(resizeData);
        break;
      }

      case "disconnect":
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState();
        sshConn = null;
        sshStream = null;
        break;

      case "get_cwd": {
        const activeStream =
          sessionManager.getSession(currentSessionId)?.sshStream ?? sshStream;
        if (!activeStream) {
          ws.send(JSON.stringify({ type: "cwd", path: "/" }));
          break;
        }
        cwdPending = true;
        cwdBuffer = "";
        activeStream.write('\x15a=SKYNET_CWD; echo "$a:$(pwd)"\r');
        break;
      }

      // Patch #120 (2026-07-22): compose-box "stop" button safety valve.
      // Sends Ctrl-C into the attached tmux session so user can pull the
      // emergency brake when Claude Code goes rogue mid-run without
      // switching to raw-terminal mode and typing ^C herself.
      //
      // Plumbing reuses patch #118 byte-for-byte: `tmux send-keys ...
      // C-c` over the same multiplexed sshConn used by pretty-view
      // submit; if the pane isn't tmux-attached (no `tmuxSessionName`
      // cached) OR the exec errors, falls back to writing a raw `\x03`
      // byte to the PTY. Non-tmux SSH panes get the raw-byte path
      // unconditionally. No setTimeout (unlike #118) — Ctrl-C interrupts
      // Ink's input pipeline regardless of paste-detection framing state,
      // so it fires synchronously on message receipt.
      //
      // Two sshLogger.info events emit for diagnostic pinning:
      //   ssh_input_tmux_send_keys_interrupt         (send-keys success)
      //   ssh_input_interrupt_raw_byte_fallback      (raw-byte fallback)
      case "interrupt": {
        const session = currentSessionId
          ? sessionManager.getSession(currentSessionId)
          : null;
        const tmuxTarget = session?.tmuxSessionName ?? null;
        const submitConn = session?.sshConn ?? sshConn;
        const interruptStream = session?.sshStream ?? sshStream;
        const fallbackToRawByte = (reason: string, err?: Error) => {
          sshLogger.info(
            "Interrupt: falling back to raw Ctrl-C byte (patch #120)",
            {
              operation: "ssh_input_interrupt_raw_byte_fallback",
              userId,
              tmuxTarget,
              reason,
              error: err?.message,
            },
          );
          try {
            interruptStream?.write("\x03");
          } catch (writeErr) {
            sshLogger.error(
              "Interrupt raw-byte write failed",
              writeErr instanceof Error
                ? writeErr
                : new Error(String(writeErr)),
              {
                operation: "ssh_input_interrupt_raw_byte",
                userId,
              },
            );
          }
        };
        if (!interruptStream) {
          sshLogger.warn(
            "Interrupt: no active SSH stream — dropping (patch #120)",
            {
              operation: "ssh_input_interrupt_no_stream",
              userId,
              tmuxTarget,
            },
          );
          break;
        }
        if (!submitConn || !tmuxTarget) {
          // Non-tmux-attached path: no target for send-keys, so use the
          // raw-byte path directly. Not a warning — this is the expected
          // path for raw SSH panes.
          fallbackToRawByte("no_tmux_target");
          break;
        }
        try {
          submitConn.exec(
            `tmux send-keys -t ${shellQuote(tmuxTarget)} C-c`,
            (err: Error | undefined, channel: ClientChannel) => {
              if (err || !channel) {
                fallbackToRawByte("exec_open_failed", err);
                return;
              }
              // tmux send-keys writes nothing on success. Consume + drop
              // any stdout/stderr to avoid backpressure; log INFO once
              // per successful dispatch on channel close.
              channel.on("data", () => {});
              channel.stderr?.on("data", () => {});
              channel.on("close", () => {
                sshLogger.info(
                  "Interrupt: tmux send-keys C-c dispatched (patch #120)",
                  {
                    operation: "ssh_input_tmux_send_keys_interrupt",
                    userId,
                    tmuxTarget,
                  },
                );
                try {
                  channel.end();
                } catch {
                  /* channel may already be closed — ignore */
                }
              });
              channel.on("error", (execErr: Error) => {
                // Async exec error — fall back to raw-byte. See patch
                // #118 rationale (line 662) — send-keys is atomic per
                // command so partial delivery isn't a realistic mode.
                fallbackToRawByte("exec_stream_error", execErr);
              });
            },
          );
        } catch (execErr) {
          // Synchronous throw (e.g. sshConn ended mid-dispatch): fall
          // back to raw-byte.
          fallbackToRawByte(
            "exec_sync_throw",
            execErr instanceof Error
              ? execErr
              : new Error(String(execErr)),
          );
        }
        break;
      }

      case "input": {
        const inputData = data as string;
        const inputStream =
          sessionManager.getSession(currentSessionId)?.sshStream ?? sshStream;
        const mqid = (parsed as { messageQueueItemId?: unknown })
          .messageQueueItemId;
        const isPrettyViewSubmit =
          typeof mqid === "string" && mqid.length > 0;
        if (inputStream) {
          if (inputData === "\t") {
            inputStream.write(inputData);
          } else if (
            typeof inputData === "string" &&
            inputData.startsWith("\x1b")
          ) {
            inputStream.write(inputData);
          } else if (
            isPrettyViewSubmit &&
            typeof inputData === "string" &&
            inputData.endsWith("\r")
          ) {
            // Patch #100 (2026-07-20): pretty-view submits sometimes lose
            // their trailing Enter — the whole `text\r` lands as one burst
            // and Claude Code's TUI reader treats the \r as end-of-paste
            // instead of firing submit. Split the burst so the Enter arrives
            // as a distinct keystroke.
            //
            // Patch #111 (2026-07-21): the 50ms gap was too tight — user
            // UAT'd patch #110 (which finally made this split path actually
            // fire) and long messages still landed in Claude Code's composer
            // without submitting. Claude Code's Ink input reader stays in
            // paste-detection state past 50ms for long bodies, absorbing the
            // \r as paste content instead of firing submit. Bumping to 250ms
            // gives Ink enough headroom to exit paste-detection before the
            // trailing Enter arrives, without adding any new byte sequences
            // (no bracketed-paste-markers risk on non-Claude-Code targets).
            // If a future UAT surfaces this again at 250ms, the next escalation
            // is bracketed-paste wrapping under a target-detects-BPM gate.
            //
            // Patch #118 (2026-07-22): the 250ms delay from #111a still
            // wasn't sufficient — user UAT'd during Phase 9 (2026-07-22
            // 07:40Z) and hit the same "message lands in Claude Code's
            // compose box but doesn't submit" symptom on a message that
            // wasn't even flagged as [pasted]. Root cause pinned in this
            // session: any CR arriving through the SAME PTY channel that
            // just delivered body bytes is subject to Ink's paste-detection
            // framing regardless of delay — Ink absorbs the CR as literal
            // newline content instead of firing submit. The empirically
            // validated fix (10/10 single-line + multi-line preservation
            // in local prototype 2026-07-22 09:XXZ) is to dispatch the
            // Enter as a real keyboard event via `tmux send-keys` over a
            // separate exec channel on the SAME multiplexed sshConn.
            // tmux delivers Enter to the target process as a real key
            // input outside any paste framing, so Ink treats it as a
            // submit keypress rather than paste content.
            //
            // Fallback: if the session isn't tmux-attached (no
            // tmuxSessionName cached) OR the send-keys exec errors (tmux
            // binary missing on target, SSH channel closed, etc.), we
            // fall back to writing CR to the PTY exactly like the
            // pre-patch #100/#111a path. Non-tmux SSH panes retain the
            // old (flaky) behavior but never regress. The fallback path
            // logs at INFO level via sshLogger so operators can diagnose
            // without a silent behavior change.
            //
            // Multi-line preservation: only the trailing CR is stripped
            // (existing `slice(0, -1)`); internal CRs/LFs stay in the body
            // PTY-write, so a 3-line pretty-view message arrives as one
            // submit with newlines intact. Empirically validated.
            const session = currentSessionId
              ? sessionManager.getSession(currentSessionId)
              : null;
            const tmuxTarget = session?.tmuxSessionName ?? null;
            const submitConn = session?.sshConn ?? sshConn;
            const body = inputData.slice(0, -1);
            if (body.length > 0) {
              try {
                inputStream.write(Buffer.from(body, "utf8"));
              } catch (error) {
                sshLogger.error("Error writing input to SSH stream", error, {
                  operation: "ssh_input_encoding",
                  userId,
                  dataLength: body.length,
                });
                inputStream.write(Buffer.from(body, "latin1"));
              }
            }
            setTimeout(() => {
              const fallbackToPtyCr = (
                reason: string,
                err?: Error,
              ) => {
                sshLogger.info(
                  "Falling back to CR-in-PTY submit tail (patch #118)",
                  {
                    operation: "ssh_input_tmux_send_keys_fallback",
                    userId,
                    tmuxTarget,
                    reason,
                    error: err?.message,
                  },
                );
                try {
                  inputStream.write("\r");
                } catch (writeErr) {
                  sshLogger.error(
                    "Fallback CR-in-PTY write failed",
                    writeErr instanceof Error
                      ? writeErr
                      : new Error(String(writeErr)),
                    {
                      operation: "ssh_input_delayed_enter",
                      userId,
                    },
                  );
                }
              };
              if (!submitConn || !tmuxTarget) {
                // Non-tmux-attached path: no target for send-keys, so
                // preserve pre-patch behavior. Not a warning — this is
                // an expected code path for raw SSH panes.
                try {
                  inputStream.write("\r");
                } catch (writeErr) {
                  sshLogger.error(
                    "Delayed Enter write failed",
                    writeErr instanceof Error
                      ? writeErr
                      : new Error(String(writeErr)),
                    {
                      operation: "ssh_input_delayed_enter",
                      userId,
                    },
                  );
                }
                return;
              }
              try {
                submitConn.exec(
                  `tmux send-keys -t ${shellQuote(tmuxTarget)} Enter`,
                  (err: Error | undefined, channel: ClientChannel) => {
                    if (err || !channel) {
                      fallbackToPtyCr("exec_open_failed", err);
                      return;
                    }
                    // tmux send-keys writes nothing on success. Consume
                    // and discard any stdout/stderr to avoid backpressure
                    // on the exec channel; close cleanly on channel close.
                    channel.on("data", () => {});
                    channel.stderr?.on("data", () => {});
                    channel.on("close", () => {
                      try {
                        channel.end();
                      } catch {
                        /* channel may already be closed — ignore */
                      }
                    });
                    channel.on("error", (execErr: Error) => {
                      // Async exec error — fall back to CR-in-PTY. Note:
                      // this races with an already-submitted body if the
                      // remote actually received the send-keys before
                      // erroring, but tmux send-keys is atomic per
                      // command so partial delivery isn't a realistic
                      // failure mode. The fallback CR is a safety net.
                      fallbackToPtyCr("exec_stream_error", execErr);
                    });
                  },
                );
              } catch (execErr) {
                // Synchronous throw (e.g. sshConn was ended between
                // schedule and fire): fall back to CR-in-PTY.
                fallbackToPtyCr(
                  "exec_sync_throw",
                  execErr instanceof Error
                    ? execErr
                    : new Error(String(execErr)),
                );
              }

              // Patch quick 260803-1xw REMOVED in phase 50 — the old PTY-activity-proxy watchdog is superseded by the signal-driven watchdog in src/backend/claude-session/pv-send-watchdog.ts (armed from the claude-session WS input handler; keys off the same JSONL emission that clears the frontend optimistic bubble). See .planning/phases/50-optimistic-message-bubbles/50-CONTEXT.md D-12.
            }, 250);
          } else {
            try {
              inputStream.write(Buffer.from(inputData, "utf8"));
            } catch (error) {
              sshLogger.error("Error writing input to SSH stream", error, {
                operation: "ssh_input_encoding",
                userId,
                dataLength: inputData.length,
              });
              inputStream.write(Buffer.from(inputData, "latin1"));
            }
          }
        }
        // Mark user activity — keystrokes are 100% intent by definition, so
        // no burst threshold like the PTY-output path (trackPtyActivity)
        // needs to guard against tmux clock-tick false positives. Bump
        // lastActivityAt and clear the idle overlay immediately if it was
        // emitted, so the "Claude is waiting" pulse stops the moment the
        // user starts typing.
        const inputActivitySession = currentSessionId
          ? sessionManager.getSession(currentSessionId)
          : null;
        if (inputActivitySession) {
          inputActivitySession.lastActivityAt = Date.now();
          if (inputActivitySession.idleEmitted) {
            inputActivitySession.idleEmitted = false;
            if (inputActivitySession.attachedWs?.readyState === WebSocket.OPEN) {
              inputActivitySession.attachedWs.send(
                JSON.stringify({ type: "idle", idle: false }),
              );
            }
          }
        }
        // Atomic delete-on-send (patch #60): if this input event carries a
        // `messageQueueItemId`, delete the row from the DB in the same
        // handler that wrote the input to the SSH stream. Eliminates the
        // separate HTTP DELETE round-trip that patch #55 had to keepalive-
        // fire — no keepalive race, no post-unload retry gap, no ghost
        // items on subsequent loads if the network was unhealthy at
        // send time. Fire-and-forget with error logging: if the delete
        // fails, the row remains and can be trashed via the drawer.
        if (isPrettyViewSubmit && userId) {
          getDb()
            .delete(messageQueueItems)
            .where(
              and(
                eq(messageQueueItems.id, mqid),
                eq(messageQueueItems.userId, userId),
              ),
            )
            .catch((err: unknown) => {
              sshLogger.error(
                "message-queue delete-on-send failed",
                err instanceof Error ? err : new Error(String(err)),
                {
                  operation: "message_queue_delete_on_send",
                  userId,
                  messageQueueItemId: mqid,
                },
              );
            });
        }
        break;
      }

      case "ping":
        ws.send(JSON.stringify({ type: "pong" }));
        break;

      case "tmux_attach": {
        const tmuxData = data as { sessionName: string };
        const session = currentSessionId
          ? sessionManager.getSession(currentSessionId)
          : null;
        if (session?.sshStream) {
          const existingName = tmuxData.sessionName || undefined;
          if (existingName) {
            attachOrCreateTmuxSession(session.sshStream, existingName);
            session.tmuxSessionName = existingName;
            sshLogger.info("User selected tmux session to attach", {
              operation: "tmux_user_attach",
              sessionName: existingName,
              hostId: session.hostId,
            });
            ws.send(
              JSON.stringify({
                type: "tmux_session_attached",
                sessionName: existingName,
              }),
            );
          } else {
            const newName = `skynet-${session.hostId}-${Date.now().toString(36).slice(-4)}`;
            attachOrCreateTmuxSession(session.sshStream, undefined, newName);
            const sshConn = session.sshConn;
            if (sshConn) {
              (async () => {
                const confirmed = await waitForTmuxSession(sshConn, newName);
                session.tmuxSessionName = confirmed;
                sshLogger.info("User requested new tmux session", {
                  operation: "tmux_user_create",
                  sessionName: confirmed,
                  hostId: session.hostId,
                });
                ws.send(
                  JSON.stringify({
                    type: "tmux_session_created",
                    sessionName: confirmed,
                  }),
                );
              })();
            }
          }
        }
        break;
      }

      case "tmux_detach": {
        const session = currentSessionId
          ? sessionManager.getSession(currentSessionId)
          : null;
        if (session?.sshConn && session.tmuxSessionName) {
          const tmuxName = session.tmuxSessionName;
          session.sshStream?.write("\x02d");
          session.tmuxSessionName = null;
          sshLogger.info("User detached from tmux session", {
            operation: "tmux_user_detach",
            sessionName: tmuxName,
            hostId: session.hostId,
          });
          ws.send(
            JSON.stringify({ type: "tmux_detached", sessionName: tmuxName }),
          );
        }
        break;
      }

      case "totp_response": {
        const totpData = data as TOTPResponseData;
        if (keyboardInteractiveFinish && totpData?.code) {
          if (totpTimeout) {
            clearTimeout(totpTimeout);
            totpTimeout = null;
          }
          const totpCode = totpData.code;
          keyboardInteractiveFinish([totpCode]);
          keyboardInteractiveFinish = null;
          totpPromptSent = false;
        } else {
          sshLogger.warn("TOTP response received but no callback available", {
            operation: "totp_response_error",
            userId,
            hasCallback: !!keyboardInteractiveFinish,
            hasCode: !!totpData?.code,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message: "TOTP authentication state lost. Please reconnect.",
            }),
          );
        }
        break;
      }

      case "password_response": {
        const passwordData = data as TOTPResponseData;
        if (keyboardInteractiveFinish && passwordData?.code) {
          if (totpTimeout) {
            clearTimeout(totpTimeout);
            totpTimeout = null;
          }
          const password = passwordData.code;
          keyboardInteractiveFinish([password]);
          keyboardInteractiveFinish = null;
        } else {
          sshLogger.warn(
            "Password response received but no callback available",
            {
              operation: "password_response_error",
              userId,
              hasCallback: !!keyboardInteractiveFinish,
              hasCode: !!passwordData?.code,
            },
          );
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Password authentication state lost. Please reconnect.",
            }),
          );
        }
        break;
      }

      case "warpgate_auth_continue": {
        if (keyboardInteractiveFinish) {
          if (warpgateAuthTimeout) {
            clearTimeout(warpgateAuthTimeout);
            warpgateAuthTimeout = null;
          }
          keyboardInteractiveFinish([""]);
          keyboardInteractiveFinish = null;
          warpgateAuthPromptSent = false;
        }
        break;
      }

      case "reconnect_with_credentials": {
        const credentialsData = data as {
          cols: number;
          rows: number;
          hostConfig: ConnectToHostData["hostConfig"];
          password?: string;
          sshKey?: string;
          keyPassword?: string;
        };

        if (credentialsData.password) {
          credentialsData.hostConfig.password = credentialsData.password;
          credentialsData.hostConfig.authType = "password";
          (
            credentialsData.hostConfig as Record<string, unknown>
          ).userProvidedPassword = true;
        } else if (credentialsData.sshKey) {
          credentialsData.hostConfig.key = credentialsData.sshKey;
          credentialsData.hostConfig.keyPassword = credentialsData.keyPassword;
          credentialsData.hostConfig.authType = "key";
        } else if (credentialsData.keyPassword) {
          credentialsData.hostConfig.keyPassword = credentialsData.keyPassword;
        }

        isAwaitingAuthCredentials = false;
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState();
        sshConn = null;
        sshStream = null;

        const reconnectData: ConnectToHostData = {
          cols: credentialsData.cols,
          rows: credentialsData.rows,
          hostConfig: credentialsData.hostConfig,
        };

        handleConnectToHost(reconnectData).catch((error) => {
          const errMsg =
            error instanceof Error ? error.message : "Unknown error";
          if (
            errMsg.includes("Cannot parse privateKey") &&
            errMsg.includes("no passphrase")
          ) {
            isAwaitingAuthCredentials = true;
            ws.send(
              JSON.stringify({
                type: "passphrase_required",
                message:
                  "The SSH key is encrypted. Please enter the passphrase to unlock it.",
              }),
            );
            return;
          }
          sshLogger.error("Failed to reconnect with credentials", error, {
            operation: "ssh_reconnect_with_credentials",
            userId,
            hostId: credentialsData.hostConfig?.id,
            ip: credentialsData.hostConfig?.ip,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Failed to connect with provided credentials: " + errMsg,
            }),
          );
        });
        break;
      }

      case "opkssh_start_auth": {
        const opksshData = data as { hostId: number };
        try {
          const { startOPKSSHAuth } = await import("./opkssh-auth.js");
          const { getRequestOrigin } =
            await import("../utils/request-origin.js");
          const db = getDb();
          const hostRow = await db
            .select()
            .from(hosts)
            .where(eq(hosts.id, opksshData.hostId))
            .limit(1);
          if (!hostRow || hostRow.length === 0) {
            sshLogger.error(
              `Host ${opksshData.hostId} not found for OPKSSH auth`,
              {
                operation: "opkssh_start_auth_host_not_found",
                userId,
                hostId: opksshData.hostId,
              },
            );
            ws.send(
              JSON.stringify({
                type: "opkssh_error",
                requestId: "",
                error: "Host not found",
              }),
            );
            break;
          }
          const hostname = hostRow[0].name || hostRow[0].ip;
          const requestOrigin = getRequestOrigin(req);
          await startOPKSSHAuth(
            userId,
            opksshData.hostId,
            hostname,
            ws,
            requestOrigin,
          );
        } catch (error) {
          sshLogger.error("Failed to start OPKSSH auth", error, {
            operation: "opkssh_start_auth_error",
            userId,
            hostId: opksshData.hostId,
          });
          ws.send(
            JSON.stringify({
              type: "opkssh_error",
              requestId: "",
              error: "Failed to start OPKSSH authentication",
            }),
          );
        }
        break;
      }

      case "opkssh_cancel": {
        const cancelData = data as { requestId: string };
        try {
          const { cancelAuthSession } = await import("./opkssh-auth.js");
          cancelAuthSession(cancelData.requestId);
          resetConnectionState();
        } catch (error) {
          sshLogger.error("Failed to cancel OPKSSH auth", error, {
            operation: "opkssh_cancel_error",
            userId,
          });
        }
        break;
      }

      case "opkssh_browser_opened": {
        break;
      }

      case "opkssh_auth_completed": {
        const completedData = data as {
          hostId: number;
          cols?: number;
          rows?: number;
          hostConfig?: ConnectToHostData["hostConfig"];
        };

        resetConnectionState();

        const reconnectConfig: ConnectToHostData = {
          cols: completedData.cols || 80,
          rows: completedData.rows || 24,
          hostConfig:
            completedData.hostConfig ||
            ({
              id: completedData.hostId,
              ip: "",
              port: 22,
              username: "",
              userId,
            } as ConnectToHostData["hostConfig"]),
        };

        handleConnectToHost(reconnectConfig).catch((error) => {
          sshLogger.error("Failed to reconnect after OPKSSH auth", error, {
            operation: "opkssh_reconnect_error",
            userId,
            hostId: completedData.hostId,
          });
          ws.send(
            JSON.stringify({
              type: "error",
              message:
                "Failed to connect after authentication: " +
                (error instanceof Error ? error.message : "Unknown error"),
            }),
          );
        });
        break;
      }

      default:
        sshLogger.warn("Unknown message type received", {
          operation: "websocket_message_unknown_type",
          userId,
          messageType: type,
        });
    }
  });

  async function handleConnectToHost(data: ConnectToHostData) {
    const {
      hostConfig,
      initialPath,
      executeCommand,
      targetTmuxSession,
      tmuxAllowCreate,
    } = data;
    const {
      id,
      ip: rawIp,
      port: clientPort,
      username: clientUsername,
      password,
      key,
      keyPassword,
      keyType,
      authType,
      credentialId,
    } = hostConfig;
    sshLogger.info("Resolving SSH host configuration", {
      operation: "terminal_host_resolve",
      sessionId,
      userId,
      hostId: id,
    });

    // With a host entry named, the route is the caller's own stored one —
    // the key check runs against that entry, so the address can't be the
    // client's. Without one (quick connect) the key check gets no entry.
    let route: ConnectionRoute;
    try {
      route = await resolveConnectionRoute({ ...hostConfig, ip: rawIp, port: clientPort }, userId);
    } catch (error) {
      if (error instanceof NotYourHostError) {
        sshLogger.warn("Terminal connection refused: host entry isn't the caller's", {
          operation: "terminal_host_not_owned",
          userId,
          hostId: id,
        });
        ws.send(JSON.stringify({ type: "error", message: error.message, code: "HOST_NOT_OWNED" }));
        return;
      }
      throw error;
    }
    if (route.entry) {
      hostConfig.ip = route.ip;
      hostConfig.port = route.port;
      hostConfig.jumpHosts = route.jumpHosts;
      hostConfig.useSocks5 = route.useSocks5;
      hostConfig.socks5Host = route.socks5Host;
      hostConfig.socks5Port = route.socks5Port;
      hostConfig.socks5Username = route.socks5Username;
      hostConfig.socks5Password = route.socks5Password;
      hostConfig.socks5ProxyChain = route.socks5ProxyChain;
      hostConfig.portKnockSequence = route.portKnockSequence;
      hostConfig.terminalConfig = withStoredCloudflareRoute(
        hostConfig.terminalConfig,
        route.entry.terminalConfig as unknown as Record<string, unknown> | undefined,
      ) as ConnectToHostData["hostConfig"]["terminalConfig"];
    }
    const ip = route.ip;
    const port = route.port;
    let username = clientUsername;
    if (route.entry && (!username || typeof username !== "string" || username.trim() === "")) {
      username = route.entry.username;
    }

    const sendLog = (
      stage: string,
      level: string,
      message: string,
      details?: Record<string, unknown>,
    ) => {
      ws.send(
        JSON.stringify({
          type: "connection_log",
          data: { stage, level, message, details },
        }),
      );
    };

    if (!username || typeof username !== "string" || username.trim() === "") {
      sshLogger.error("Invalid username provided", undefined, {
        operation: "ssh_connect",
        hostId: id,
        ip,
      });
      ws.send(
        JSON.stringify({ type: "error", message: "Invalid username provided" }),
      );
      return;
    }

    if (!ip || typeof ip !== "string" || ip.trim() === "") {
      sshLogger.error("Invalid IP provided", undefined, {
        operation: "ssh_connect",
        hostId: id,
        username,
      });
      ws.send(
        JSON.stringify({ type: "error", message: "Invalid IP provided" }),
      );
      return;
    }

    if (!port || typeof port !== "number" || port <= 0) {
      sshLogger.error("Invalid port provided", undefined, {
        operation: "ssh_connect",
        hostId: id,
        ip,
        username,
        port,
      });
      ws.send(
        JSON.stringify({ type: "error", message: "Invalid port provided" }),
      );
      return;
    }

    if (isConnecting || isConnected) {
      sshLogger.warn("Connection already in progress or established", {
        operation: "ssh_connect",
        hostId: id,
        isConnecting,
        isConnected,
      });
      ws.send(
        JSON.stringify({
          type: "error",
          message: "Connection already in progress",
          code: "DUPLICATE_CONNECTION",
        }),
      );
      return;
    }

    isConnecting = true;
    sshConn = new Client();
    // Set by the reuse-existing-session branch below when we intentionally
    // end() this fresh sshConn because the tab-instance already had a live
    // session we want to attach to instead. The close-event that end() will
    // fire must NOT be surfaced to the client as "disconnected", or the WS
    // that just successfully attached will pop the Connection Lost overlay.
    let sessionWasTakenOverByExisting = false;

    sendLog("dns", "info", `Starting address resolution of ${ip}`);
    sendLog("tcp", "info", `Connecting to ${ip} port ${port}`);

    const connectionTimeout = setTimeout(() => {
      if (sshConn && isConnecting && !isConnected) {
        sshLogger.error("SSH connection timeout", undefined, {
          operation: "ssh_connect",
          hostId: id,
          ip,
          port,
          username,
        });
        ws.send(
          JSON.stringify({ type: "error", message: "SSH connection timeout" }),
        );
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState(connectionTimeout);
      }
    }, 120000);

    let resolvedHostData:
      | (Record<string, unknown> & {
          ip?: string;
          port?: number;
          username?: string;
          password?: string;
          key?: string;
          keyPassword?: string;
          keyType?: string;
          authType?: string;
          jumpHosts?: Array<{ hostId: number }>;
          useSocks5?: boolean;
          socks5Host?: string;
          socks5Port?: number;
          socks5Username?: string;
          socks5Password?: string;
          socks5ProxyChain?: unknown;
          terminalConfig?: ConnectToHostData["hostConfig"]["terminalConfig"];
        })
      | null = null;

    // The stored entry (credentials resolved), already loaded with the route.
    resolvedHostData = route.entry as unknown as typeof resolvedHostData;
    if (resolvedHostData) {
      if (route.jumpHosts.length > 0) {
        sendLog(
          "jump",
          "info",
          `Loaded ${route.jumpHosts.length} jump host(s) from server-side host data`,
        );
      }
      if (!hostConfig.terminalConfig && resolvedHostData.terminalConfig) {
        hostConfig.terminalConfig = resolvedHostData.terminalConfig;
      }
    }

    // Resolve credentials server-side when frontend doesn't provide them
    let resolvedCredentials = {
      username,
      password,
      key,
      keyPassword,
      keyType,
      authType,
      certPublicKey: undefined as string | undefined,
    };
    const authMethodNotAvailable = false;
    if (id && userId && !password && !key) {
      try {
        if (resolvedHostData) {
          username = resolvedHostData.username || username;
          resolvedCredentials = {
            username: resolvedHostData.username || username,
            password: resolvedHostData.password,
            key: resolvedHostData.key,
            keyPassword: keyPassword || resolvedHostData.keyPassword,
            keyType: resolvedHostData.keyType,
            authType: resolvedHostData.authType,
            certPublicKey: resolvedHostData.certPublicKey as string | undefined,
          };
          sendLog(
            "auth",
            "info",
            "Credentials resolved from server-side host data",
          );
        }
      } catch (error) {
        sshLogger.warn(`Failed to resolve host credentials for ${id}`, {
          operation: "ssh_credentials",
          hostId: id,
          error: error instanceof Error ? error.message : "Unknown error",
        });
      }
    } else if (credentialId && id && userId) {
      try {
        if (resolvedHostData) {
          username = resolvedHostData.username || username;
          resolvedCredentials = {
            username: resolvedHostData.username || username,
            password: resolvedHostData.password,
            key: resolvedHostData.key,
            // Preserve user-supplied keyPassword (e.g. from passphrase dialog) over the empty DB value
            keyPassword: keyPassword || resolvedHostData.keyPassword,
            keyType: resolvedHostData.keyType,
            authType: resolvedHostData.authType,
            certPublicKey: resolvedHostData.certPublicKey as string | undefined,
          };
        }
      } catch (error) {
        sshLogger.warn(`Failed to resolve credentials for host ${id}`, {
          operation: "ssh_credentials",
          hostId: id,
          credentialId,
          error: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }

    sshConn.on("ready", () => {
      clearTimeout(connectionTimeout);
      sshLogger.success("SSH connection established", {
        operation: "terminal_ssh_connected",
        sessionId,
        userId,
        hostId: id,
        ip,
      });
      if (totpPromptSent) {
        authLogger.success("TOTP verification successful for SSH session", {
          operation: "terminal_totp_success",
          sessionId,
          userId,
          hostId: id,
        });
      }
      sendLog("handshake", "success", "SSH handshake completed");
      sendLog("auth", "success", `Authentication successful for ${username}`);
      sendLog("connected", "success", "Connection established");

      const hostDisplayName = `${username}@${ip}:${port}`;
      const tabInstanceId = hostConfig.instanceId;
      currentSessionId = sessionManager.createSession(
        userId,
        id,
        hostDisplayName,
        data.cols,
        data.rows,
        tabInstanceId,
      );

      // If createSession returned an existing live session (duplicate tabInstanceId),
      // close the newly-established SSH connection and attach this WS to the live session instead.
      const existingSession = sessionManager.getSession(currentSessionId);
      if (
        existingSession &&
        existingSession.sshStream &&
        !existingSession.sshStream.destroyed &&
        existingSession.sshConn !== sshConn
      ) {
        sshLogger.info(
          "Reusing existing live session after duplicate connectToHost, closing new SSH conn",
          {
            operation: "terminal_reuse_existing_session",
            sessionId: currentSessionId,
            tabInstanceId,
            userId,
          },
        );
        try {
          sessionWasTakenOverByExisting = true;
          sshConn?.end();
        } catch {
          /* ignore */
        }
        sshConn = null;

        sshStream = existingSession.sshStream;
        sshConn = existingSession.sshConn;
        isConnecting = false;
        isConnected = true;
        sessionManager.attachWs(currentSessionId, userId, ws, tabInstanceId);

        const buffered = sessionManager.getBuffer(existingSession);
        if (buffered) {
          ws.send(JSON.stringify({ type: "data", data: buffered }));
        }
        ws.send(
          JSON.stringify({
            type: "sessionCreated",
            sessionId: currentSessionId,
          }),
        );
        ws.send(
          JSON.stringify({
            type: "sessionAttached",
            sessionId: currentSessionId,
          }),
        );
        ws.send(
          JSON.stringify({ type: "connected", message: "Session reattached" }),
        );

        cleanupAuthState(connectionTimeout);
        return;
      }

      sshLogger.info("Terminal session created after SSH ready", {
        operation: "terminal_session_created",
        sessionId: currentSessionId,
        userId,
        hostId: id,
        tabInstanceId,
        ip,
        port,
      });

      const conn = sshConn;

      if (!conn || isCleaningUp || !sshConn) {
        sshLogger.warn(
          "SSH connection was cleaned up before shell could be created",
          {
            operation: "ssh_shell",
            hostId: id,
            ip,
            port,
            username,
            isCleaningUp,
            connNull: !conn,
            sshConnNull: !sshConn,
          },
        );
        ws.send(
          JSON.stringify({
            type: "error",
            message:
              "SSH connection was closed before terminal could be created",
          }),
        );
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState(connectionTimeout);
        return;
      }

      isShellInitializing = true;
      isConnecting = false;
      isConnected = true;

      if (!sshConn) {
        sshLogger.error(
          "SSH connection became null right before shell creation",
          {
            operation: "ssh_shell",
            hostId: id,
          },
        );
        ws.send(
          JSON.stringify({
            type: "error",
            message: "SSH connection lost during setup",
          }),
        );
        isShellInitializing = false;
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState(connectionTimeout);
        return;
      }

      sshLogger.info("Creating shell", {
        operation: "ssh_shell_start",
        hostId: id,
        ip,
        port,
        username,
      });

      let shellCallbackReceived = false;
      const shellTimeout = setTimeout(() => {
        if (!shellCallbackReceived && isShellInitializing) {
          sshLogger.error("Shell creation timeout - no response from server", {
            operation: "ssh_shell_timeout",
            hostId: id,
            ip,
            port,
            username,
          });
          isShellInitializing = false;
          ws.send(
            JSON.stringify({
              type: "error",
              message:
                "Shell creation timeout. The server may not support interactive shells or the connection was interrupted.",
            }),
          );
          if (currentSessionId) {
            sessionManager.destroySession(currentSessionId);
            currentSessionId = null;
          }
          cleanupAuthState(connectionTimeout);
        }
      }, 15000);

      conn.shell(
        {
          rows: data.rows,
          cols: data.cols,
          term: "xterm-256color",
        } as PseudoTtyOptions,
        (err, stream) => {
          shellCallbackReceived = true;
          clearTimeout(shellTimeout);
          isShellInitializing = false;

          if (err) {
            sshLogger.error("Shell error", err, {
              operation: "ssh_shell",
              hostId: id,
              ip,
              port,
              username,
            });
            ws.send(
              JSON.stringify({
                type: "error",
                message: "Shell error: " + err.message,
              }),
            );
            if (currentSessionId) {
              sessionManager.destroySession(currentSessionId);
              currentSessionId = null;
            }
            cleanupAuthState(connectionTimeout);
            return;
          }

          sshStream = stream;
          sshLogger.success("Terminal shell channel opened", {
            operation: "terminal_shell_opened",
            sessionId,
            userId,
            hostId: id,
            termType: "xterm-256color",
          });

          if (currentSessionId) {
            sessionManager.setSSHState(
              currentSessionId,
              sshConn!,
              stream,
              lastJumpClient,
            );
            sessionManager.attachWs(currentSessionId, userId, ws);

            ws.send(
              JSON.stringify({
                type: "sessionCreated",
                sessionId: currentSessionId,
              }),
            );

            sshLogger.info("Session ready for persistence", {
              operation: "session_ready",
              sessionId: currentSessionId,
              userId,
              hostId: id,
            });
          }

          const boundSessionId = currentSessionId;

          const CWD_SENTINEL = "SKYNET_CWD:";

          // Idle-pulse activity gating. The PTY emits small periodic bursts
          // (tmux status-bar repaints, e.g. a clock that ticks every minute)
          // that aren't real user-visible "Claude is doing something" signals.
          // We treat a burst as activity only if it accumulates past
          // ACTIVITY_BURST_BYTES without a >QUIET_BURST_RESET_MS gap of
          // silence. An isolated ~50-200 byte status-bar refresh stays below
          // the threshold; Claude's spinner frames (~50-100 bytes every
          // ~100ms) accumulate within ~500ms and cross it normally.
          const QUIET_BURST_RESET_MS = 250;
          const ACTIVITY_BURST_BYTES = 512;
          const trackPtyActivity = (byteCount: number) => {
            const s = sessionManager.getSession(boundSessionId);
            if (!s) return;
            const now = Date.now();
            if (now - s.lastByteAt > QUIET_BURST_RESET_MS) {
              s.burstBytes = 0;
            }
            s.lastByteAt = now;
            s.burstBytes += byteCount;
            if (s.burstBytes < ACTIVITY_BURST_BYTES) return;

            s.lastActivityAt = now;
            if (s.idleEmitted) {
              s.idleEmitted = false;
              if (s.attachedWs?.readyState === WebSocket.OPEN) {
                s.attachedWs.send(
                  JSON.stringify({ type: "idle", idle: false }),
                );
              }
            }
          };

          stream.on("data", (data: Buffer) => {
            try {
              let utf8String = data.toString("utf-8");

              if (cwdPending) {
                cwdBuffer += utf8String;
                const sentinelIdx = cwdBuffer.indexOf(CWD_SENTINEL);
                if (sentinelIdx !== -1) {
                  const afterSentinel = cwdBuffer.slice(
                    sentinelIdx + CWD_SENTINEL.length,
                  );
                  const newlineIdx = afterSentinel.search(/[\r\n]/);
                  if (newlineIdx !== -1) {
                    const cwd =
                      afterSentinel.slice(0, newlineIdx).trim() || "/";
                    cwdPending = false;
                    // Strip the sentinel line from output sent to terminal
                    const beforeSentinel = cwdBuffer.slice(0, sentinelIdx);
                    const afterNewline = afterSentinel.slice(newlineIdx);
                    utf8String = beforeSentinel + afterNewline;
                    cwdBuffer = "";
                    const attachedWs =
                      sessionManager.getSession(boundSessionId)?.attachedWs ??
                      ws;
                    if (attachedWs.readyState === WebSocket.OPEN) {
                      attachedWs.send(
                        JSON.stringify({ type: "cwd", path: cwd }),
                      );
                    }
                  } else {
                    return;
                  }
                } else {
                  return;
                }
              }

              if (!utf8String) return;

              const session = sessionManager.getSession(boundSessionId);
              if (session) {
                sessionManager.bufferOutput(boundSessionId!, utf8String);

                trackPtyActivity(utf8String.length);

                if (session.attachedWs?.readyState === WebSocket.OPEN) {
                  session.attachedWs.send(
                    JSON.stringify({ type: "data", data: utf8String }),
                  );
                }
              }
            } catch (error) {
              sshLogger.error("Error encoding terminal data", error, {
                operation: "terminal_data_encoding",
                hostId: id,
                dataLength: data.length,
              });
              const fallback = data.toString("latin1");
              const session = sessionManager.getSession(boundSessionId);
              if (session) {
                sessionManager.bufferOutput(boundSessionId!, fallback);

                trackPtyActivity(fallback.length);

                if (session.attachedWs?.readyState === WebSocket.OPEN) {
                  session.attachedWs.send(
                    JSON.stringify({ type: "data", data: fallback }),
                  );
                }
              }
            }
          });

          stream.on("close", (code: number | null) => {
            const session = sessionManager.getSession(boundSessionId);
            if (session?.attachedWs?.readyState === WebSocket.OPEN) {
              if (code != null) {
                session.attachedWs.send(
                  JSON.stringify({
                    type: "session_ended",
                    code,
                  }),
                );
              } else {
                session.attachedWs.send(
                  JSON.stringify({
                    type: "disconnected",
                    message: "Connection lost",
                    graceful: true,
                  }),
                );
              }
            }
            if (boundSessionId) {
              sessionManager.destroySession(boundSessionId);
              if (currentSessionId === boundSessionId) {
                currentSessionId = null;
              }
            }
          });

          stream.on("error", (err: Error) => {
            sshLogger.error("SSH stream error", err, {
              operation: "ssh_stream",
              hostId: id,
              ip,
              port,
              username,
            });
            const session = sessionManager.getSession(boundSessionId);
            if (session?.attachedWs?.readyState === WebSocket.OPEN) {
              session.attachedWs.send(
                JSON.stringify({
                  type: "error",
                  message: "SSH stream error: " + err.message,
                }),
              );
            }
          });

          // Idle-pulse ticker: every 1s, if this session is a tmux session running
          // `claude` AND the PTY has been silent for ≥4s, push {type:"idle",idle:true}.
          // The frontend overlays a pulsing yellow border on the pane. Activity in
          // the data handler clears the flag and emits idle:false.
          const IDLE_THRESHOLD_MS = 4000;
          const idleSession = sessionManager.getSession(boundSessionId);
          if (idleSession && !idleSession.idleCheckTimer) {
            idleSession.idleCheckTimer = setInterval(async () => {
              const s = sessionManager.getSession(boundSessionId);
              if (!s) return;
              if (
                !s.attachedWs ||
                s.attachedWs.readyState !== WebSocket.OPEN
              )
                return;
              if (s.idleCheckInFlight) return;
              if (!s.tmuxSessionName || !s.sshConn) return;

              // Fast path: after the initial state has been emitted, only run
              // the tmux query when we have a chance of transitioning idle:true.
              // Activity bursts trigger idle:false via the data handler, not here.
              if (
                s.initialStateEmitted &&
                (s.idleEmitted ||
                  Date.now() - s.lastActivityAt < IDLE_THRESHOLD_MS)
              ) {
                return;
              }

              s.idleCheckInFlight = true;
              try {
                const cmd = await queryPaneCurrentCommand(
                  s.sshConn,
                  s.tmuxSessionName,
                );
                if (cmd !== "claude") return;

                const nowIdle =
                  Date.now() - s.lastActivityAt >= IDLE_THRESHOLD_MS;

                if (!s.initialStateEmitted) {
                  // First tick after WS attach: emit a definitive answer
                  // whichever direction it is, so consumers like pretty view's
                  // WIP bubble have an initial state without waiting for a
                  // transition that may never come on a session that's
                  // continuously busy.
                  s.initialStateEmitted = true;
                  s.idleEmitted = nowIdle;
                  if (s.attachedWs?.readyState === WebSocket.OPEN) {
                    s.attachedWs.send(
                      JSON.stringify({ type: "idle", idle: nowIdle }),
                    );
                  }
                  return;
                }

                // Post-initial: only emit on the busy → idle transition.
                if (nowIdle && !s.idleEmitted) {
                  s.idleEmitted = true;
                  if (s.attachedWs?.readyState === WebSocket.OPEN) {
                    s.attachedWs.send(
                      JSON.stringify({ type: "idle", idle: true }),
                    );
                  }
                }
              } catch {
                // ignore — try again next tick
              } finally {
                s.idleCheckInFlight = false;
              }
            }, 1000);
          }

          const autoTmux = hostConfig.terminalConfig?.autoTmux !== false;

          // Helper to run initialPath/executeCommand after the shell
          // (or tmux session) is ready
          const runPostShellCommands = (delay: number) => {
            setTimeout(() => {
              if (initialPath && initialPath.trim() !== "") {
                const cdCommand = `cd "${initialPath.replace(/"/g, '\\"')}"\r`;
                stream.write(cdCommand);
              }
              if (executeCommand && executeCommand.trim() !== "") {
                setTimeout(() => {
                  stream.write(`${executeCommand}\r`);
                }, 300);
              }
            }, delay);
          };

          if (autoTmux && conn) {
            (async () => {
              try {
                const detection = await detectTmux(conn);
                if (
                  detection.available &&
                  targetTmuxSession &&
                  targetTmuxSession.trim() !== ""
                ) {
                  // Caller asked for a specific named session. Distinguish
                  // "exists" (attach), "missing + allow create" (New Session
                  // dialog: create), and "missing + attach-only" (URL /
                  // persisted-tab restore: emit tmux_session_missing so the
                  // client paints an inline error instead of spawning a
                  // phantom empty session with the same name).
                  const name = targetTmuxSession.trim();
                  const exists = detection.sessions.some(
                    (s) => s.name === name,
                  );

                  if (!exists && !tmuxAllowCreate) {
                    sshLogger.info(
                      "Requested tmux session missing on host; attach-only",
                      {
                        operation: "tmux_target_missing",
                        sessionName: name,
                        hostId: id,
                      },
                    );
                    ws.send(
                      JSON.stringify({
                        type: "tmux_session_missing",
                        sessionName: name,
                      }),
                    );
                    try {
                      stream.end();
                    } catch {}
                    return;
                  }

                  if (exists) {
                    attachOrCreateTmuxSession(stream, name);
                  } else {
                    attachOrCreateTmuxSession(stream, undefined, name);
                  }
                  const confirmed = await waitForTmuxSession(conn, name);
                  const session = sessionManager.getSession(boundSessionId);
                  if (session) {
                    session.tmuxSessionName = confirmed ?? name;
                  }
                  sshLogger.info(
                    exists
                      ? "Attached to targeted tmux session"
                      : "Created targeted tmux session",
                    {
                      operation: "tmux_target_session",
                      sessionName: confirmed ?? name,
                      hostId: id,
                    },
                  );
                  ws.send(
                    JSON.stringify({
                      type: exists
                        ? "tmux_session_attached"
                        : "tmux_session_created",
                      sessionName: confirmed ?? name,
                    }),
                  );
                  runPostShellCommands(0);
                  return;
                }
                if (!detection.available) {
                  sshLogger.warn("tmux not found on remote host", {
                    operation: "tmux_detection",
                    hostId: id,
                  });
                  ws.send(
                    JSON.stringify({
                      type: "tmux_unavailable",
                      message:
                        "tmux is not installed on the remote host. Falling back to standard shell.",
                    }),
                  );
                  runPostShellCommands(0);
                } else if (
                  detection.sessions.length === 0 ||
                  tmuxAllowCreate
                ) {
                  // tmuxAllowCreate is the New Agent dialog's create-intent
                  // signal: honor it regardless of what already exists on the
                  // host. Otherwise the exactly-1 branch below silently hijacks
                  // the new WebSocket onto that lone session (mounting the fresh
                  // tab on someone else's live claude), and the ≥2 branch would
                  // offer a picker for a choice the caller didn't ask to make.
                  const newName = `skynet-${id}-${Date.now().toString(36).slice(-4)}`;
                  attachOrCreateTmuxSession(stream, undefined, newName);
                  const confirmed = await waitForTmuxSession(conn, newName);
                  const session = sessionManager.getSession(boundSessionId);
                  if (session) {
                    session.tmuxSessionName = confirmed;
                  }
                  sshLogger.info("Created new tmux session", {
                    operation: "tmux_new_session",
                    sessionName: confirmed,
                    hostId: id,
                  });
                  ws.send(
                    JSON.stringify({
                      type: "tmux_session_created",
                      sessionName: confirmed,
                    }),
                  );
                  runPostShellCommands(0);
                } else if (detection.sessions.length === 1) {
                  attachOrCreateTmuxSession(stream, detection.sessions[0].name);
                  const sessionName = detection.sessions[0].name;
                  const session = sessionManager.getSession(boundSessionId);
                  if (session) {
                    session.tmuxSessionName = sessionName;
                  }
                  sshLogger.info("Auto-attached to existing tmux session", {
                    operation: "tmux_auto_attach",
                    sessionName,
                    hostId: id,
                  });
                  ws.send(
                    JSON.stringify({
                      type: "tmux_session_attached",
                      sessionName,
                    }),
                  );
                  // Reattaching to existing session -- don't re-run
                  // initialPath/executeCommand since the session already
                  // has its own state
                } else {
                  sshLogger.info(
                    "Multiple tmux sessions found, sending list to frontend",
                    {
                      operation: "tmux_sessions_available",
                      sessions: detection.sessions,
                      hostId: id,
                    },
                  );
                  ws.send(
                    JSON.stringify({
                      type: "tmux_sessions_available",
                      sessions: detection.sessions,
                    }),
                  );
                  // Commands deferred until user picks a session
                }
              } catch (error) {
                sshLogger.error("tmux detection failed", error, {
                  operation: "tmux_detection_error",
                  hostId: id,
                });
                // Fallback: run commands in plain shell
                runPostShellCommands(0);
              }
            })();
          } else {
            // No tmux -- run commands directly as before
            runPostShellCommands(0);
          }

          ws.send(
            JSON.stringify({ type: "connected", message: "SSH connected" }),
          );

          if (id && hostConfig.userId) {
            (async () => {
              try {
                const hostResults = await SimpleDBOps.select(
                  getDb()
                    .select()
                    .from(hosts)
                    .where(
                      and(
                        eq(hosts.id, id),
                        eq(hosts.userId, hostConfig.userId!),
                      ),
                    ),
                  "ssh_data",
                  hostConfig.userId!,
                );

                const hostName =
                  hostResults.length > 0 && hostResults[0].name
                    ? hostResults[0].name
                    : `${username}@${ip}:${port}`;

                await axios.post(
                  "http://localhost:30006/activity/log",
                  {
                    type: "terminal",
                    hostId: id,
                    hostName,
                  },
                  {
                    headers: {
                      Authorization: `Bearer ${await authManager.generateJWTToken(hostConfig.userId!)}`,
                    },
                  },
                );
              } catch (error) {
                sshLogger.warn("Failed to log terminal activity", {
                  operation: "activity_log_error",
                  userId: hostConfig.userId,
                  hostId: id,
                  error:
                    error instanceof Error ? error.message : "Unknown error",
                });
              }
            })();
          }
        },
      );
    });

    sshConn.on("error", (err: Error) => {
      clearTimeout(connectionTimeout);

      sendLog("error", "error", `Connection error: ${err.message}`);

      sshLogger.error("SSH connection error", err, {
        operation: "ssh_connect",
        hostId: id,
        ip,
        port,
        username,
        authType: resolvedCredentials.authType,
        warpgateAuthPromptSent,
        isKeyboardInteractive,
        hasKeyboardInteractiveFinish: !!keyboardInteractiveFinish,
        keyboardInteractiveResponded,
      });

      if (
        resolvedCredentials.authType === "opkssh" &&
        err.message.includes("All configured authentication methods failed")
      ) {
        sshLogger.warn("OPKSSH authentication failed - invalidating token", {
          operation: "opkssh_auth_failed",
          hostId: id,
          userId,
          error: err.message,
        });

        (async () => {
          try {
            const { invalidateOPKSSHToken } = await import("./opkssh-auth.js");
            await invalidateOPKSSHToken(userId, id, "SSH auth failed");
          } catch (invalidateError) {
            sshLogger.error("Failed to invalidate OPKSSH token", {
              operation: "opkssh_token_invalidation_error",
              userId,
              hostId: id,
              error: invalidateError,
            });
          }
        })();

        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState(connectionTimeout);

        sendLog(
          "auth",
          "error",
          "OPKSSH certificate authentication failed. Please authenticate again.",
        );

        ws.send(
          JSON.stringify({
            type: "opkssh_auth_required",
            hostId: id,
            message:
              "OPKSSH authentication failed or expired. Please authenticate again.",
          }),
        );
        return;
      }

      if (
        err.message.includes("Cannot parse privateKey") &&
        err.message.includes("no passphrase")
      ) {
        sendLog(
          "auth",
          "error",
          "SSH key is encrypted but no passphrase was provided",
        );
        isAwaitingAuthCredentials = true;
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState(connectionTimeout);
        ws.send(
          JSON.stringify({
            type: "passphrase_required",
            message:
              "The SSH key is encrypted. Please enter the passphrase to unlock it.",
          }),
        );
        return;
      }

      if (
        authMethodNotAvailable &&
        resolvedCredentials.authType === "none" &&
        !isKeyboardInteractive
      ) {
        sendLog(
          "auth",
          "error",
          "Server does not support keyboard-interactive authentication",
        );
        isAwaitingAuthCredentials = true;
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState(connectionTimeout);
        ws.send(
          JSON.stringify({
            type: "auth_method_not_available",
            message:
              "The server does not support keyboard-interactive authentication. Please provide credentials.",
          }),
        );
        return;
      }

      if (
        resolvedCredentials.authType === "none" &&
        err.message.includes("All configured authentication methods failed") &&
        !isKeyboardInteractive &&
        !keyboardInteractiveResponded
      ) {
        isAwaitingAuthCredentials = true;
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState(connectionTimeout);
        ws.send(
          JSON.stringify({
            type: "auth_method_not_available",
            message:
              "The server does not support keyboard-interactive authentication. Please provide credentials.",
          }),
        );
        return;
      }

      if (
        isKeyboardInteractive &&
        keyboardInteractiveFinish &&
        err.message.includes("All configured authentication methods failed")
      ) {
        sshLogger.warn(
          "Authentication error during keyboard-interactive - SKIPPING cleanup, waiting for user response",
          {
            operation: "ssh_error_during_keyboard_interactive_skip_cleanup",
            hostId: id,
            error: err.message,
          },
        );
        resetConnectionState();
        return;
      }

      sshLogger.error("Proceeding with cleanup after error", {
        operation: "ssh_error_cleanup",
        hostId: id,
        error: err.message,
      });

      if (
        err.message.includes("authentication") ||
        err.message.includes("Authentication")
      ) {
        authLogger.error("SSH authentication failed", err, {
          operation: "terminal_ssh_auth_failed",
          sessionId,
          userId,
          hostId: id,
          authType: resolvedCredentials.authType,
        });
        sendLog("auth", "error", `Authentication failed: ${err.message}`);
      } else {
        sendLog("error", "error", `Connection failed: ${err.message}`);
      }

      let errorMessage = "SSH error: " + err.message;
      if (isHostKeyRejection(err)) {
        errorMessage = KEY_CHANGED_MESSAGE;
      } else if (err.message.includes("No matching key exchange algorithm")) {
        errorMessage =
          "SSH error: No compatible key exchange algorithm found. This may be due to an older SSH server or network device.";
      } else if (err.message.includes("No matching cipher")) {
        errorMessage =
          "SSH error: No compatible cipher found. This may be due to an older SSH server or network device.";
      } else if (err.message.includes("No matching MAC")) {
        errorMessage =
          "SSH error: No compatible MAC algorithm found. This may be due to an older SSH server or network device.";
      } else if (
        err.message.includes("ENOTFOUND") ||
        err.message.includes("ENOENT")
      ) {
        errorMessage =
          "SSH error: Could not resolve hostname or connect to server.";
      } else if (err.message.includes("ECONNREFUSED")) {
        errorMessage =
          "SSH error: Connection refused. The server may not be running or the port may be incorrect.";
      } else if (err.message.includes("ENETUNREACH")) {
        const isIPv6 = ip && ip.includes(":");
        errorMessage = isIPv6
          ? "SSH error: Network unreachable. IPv6 may not be available in this environment. If running in Docker, enable IPv6 in the Docker daemon and network configuration."
          : "SSH error: Network unreachable. Check your network configuration and routing.";
      } else if (err.message.includes("ETIMEDOUT")) {
        errorMessage =
          "SSH error: Connection timed out. Check your network connection and server availability.";
      } else if (
        err.message.includes("ECONNRESET") ||
        err.message.includes("EPIPE")
      ) {
        errorMessage =
          "SSH error: Connection was reset. This may be due to network issues or server timeout.";
      } else if (
        err.message.includes("authentication failed") ||
        err.message.includes("Permission denied")
      ) {
        errorMessage =
          "SSH error: Authentication failed. Please check your username and password/key.";
      }

      ws.send(JSON.stringify({ type: "error", message: errorMessage }));
      if (currentSessionId) {
        sessionManager.destroySession(currentSessionId);
        currentSessionId = null;
      }
      cleanupAuthState(connectionTimeout);
    });

    sshConn.on("close", () => {
      clearTimeout(connectionTimeout);
      if (sessionWasTakenOverByExisting) {
        // The reuse-existing-session branch above called end() on this fresh
        // sshConn on purpose after attaching the ws to the pre-existing live
        // session. Firing the disconnected-send below would pop the client's
        // Connection Lost overlay on the ws that just successfully attached
        // (user 2026-08-12 desktop tab-switch bug — pane A → pane B → pane A
        // flips A to the overlay).
        sshLogger.info(
          "SSH connection closed (replaced by existing session — suppressing disconnect send)",
          {
            operation: "terminal_ssh_replaced_by_existing_session",
            sessionId,
            userId,
            hostId: id,
          },
        );
        return;
      }
      sshLogger.info("SSH connection closed", {
        operation: "terminal_ssh_disconnected",
        sessionId,
        userId,
        hostId: id,
      });

      if (isAwaitingAuthCredentials) {
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState(connectionTimeout);
        return;
      }

      if (isShellInitializing || (isConnected && !sshStream)) {
        sshLogger.warn("SSH connection closed during shell initialization", {
          operation: "ssh_close_during_init",
          hostId: id,
          ip,
          port,
          username,
          isShellInitializing,
          hasStream: !!sshStream,
        });
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "error",
              message:
                "Connection closed during shell initialization. The server may have rejected the shell request.",
            }),
          );
        }
      } else {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "disconnected",
              message: "Connection closed",
            }),
          );
        }
      }
      if (currentSessionId) {
        sessionManager.destroySession(currentSessionId);
        currentSessionId = null;
      }
      cleanupAuthState(connectionTimeout);
    });

    const sshAuthManager = new SSHAuthManager({
      userId,
      ws,
      hostId: id || 0,
      isKeyboardInteractive,
      keyboardInteractiveResponded,
      keyboardInteractiveFinish,
      totpPromptSent,
      warpgateAuthPromptSent,
      totpTimeout,
      warpgateAuthTimeout,
      totpAttempts: 0,
    });

    sshConn.on(
      "keyboard-interactive",
      (
        name: string,
        instructions: string,
        instructionsLang: string,
        prompts: Array<{ prompt: string; echo: boolean }>,
        finish: (responses: string[]) => void,
      ) => {
        if (connectionTimeout) {
          clearTimeout(connectionTimeout);
        }

        sshAuthManager.handleKeyboardInteractive(
          name,
          instructions,
          instructionsLang,
          prompts,
          finish,
          resolvedCredentials as unknown as Parameters<
            typeof sshAuthManager.handleKeyboardInteractive
          >[5],
        );

        isKeyboardInteractive = sshAuthManager.context.isKeyboardInteractive;
        keyboardInteractiveResponded =
          sshAuthManager.context.keyboardInteractiveResponded;
        keyboardInteractiveFinish =
          sshAuthManager.context.keyboardInteractiveFinish;
        totpPromptSent = sshAuthManager.context.totpPromptSent;
        warpgateAuthPromptSent = sshAuthManager.context.warpgateAuthPromptSent;
        totpTimeout = sshAuthManager.context.totpTimeout;
        warpgateAuthTimeout = sshAuthManager.context.warpgateAuthTimeout;
      },
    );

    const hostKeepaliveInterval = hostConfig.terminalConfig?.keepaliveInterval;
    const hostKeepaliveCountMax = hostConfig.terminalConfig?.keepaliveCountMax;

    const connectConfig: Record<string, unknown> = {
      host: ip,
      port,
      username,
      tryKeyboard: resolvedCredentials.authType !== "none",
      keepaliveInterval:
        typeof hostKeepaliveInterval === "number"
          ? hostKeepaliveInterval * 1000
          : 30000,
      keepaliveCountMax:
        typeof hostKeepaliveCountMax === "number" ? hostKeepaliveCountMax : 3,
      readyTimeout: 120000,
      tcpKeepAlive: true,
      tcpKeepAliveInitialDelay: 30000,
      timeout: 120000,
      hostVerifier: await SSHHostKeyVerifier.createHostVerifier(
        route.hostId,
        ip,
        port,
        ws,
        userId,
        false,
        sessionId ?? null,
      ),
      env: {
        TERM: "xterm-256color",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        LC_CTYPE: "en_US.UTF-8",
        LC_MESSAGES: "en_US.UTF-8",
        LC_MONETARY: "en_US.UTF-8",
        LC_NUMERIC: "en_US.UTF-8",
        LC_TIME: "en_US.UTF-8",
        LC_COLLATE: "en_US.UTF-8",
        COLORTERM: "truecolor",
      },
      algorithms: {
        kex: [
          "curve25519-sha256",
          "curve25519-sha256@libssh.org",
          "ecdh-sha2-nistp521",
          "ecdh-sha2-nistp384",
          "ecdh-sha2-nistp256",
          "diffie-hellman-group-exchange-sha256",
          "diffie-hellman-group18-sha512",
          "diffie-hellman-group17-sha512",
          "diffie-hellman-group16-sha512",
          "diffie-hellman-group15-sha512",
          "diffie-hellman-group14-sha256",
          "diffie-hellman-group14-sha1",
          "diffie-hellman-group-exchange-sha1",
          "diffie-hellman-group1-sha1",
        ],
        serverHostKey: [
          "ssh-ed25519",
          "ecdsa-sha2-nistp521",
          "ecdsa-sha2-nistp384",
          "ecdsa-sha2-nistp256",
          "rsa-sha2-512",
          "rsa-sha2-256",
          "ssh-rsa",
          "ssh-dss",
        ],
        cipher: SSH_ALGORITHMS.cipher,
        hmac: [
          "hmac-sha2-512-etm@openssh.com",
          "hmac-sha2-256-etm@openssh.com",
          "hmac-sha2-512",
          "hmac-sha2-256",
          "hmac-sha1",
          "hmac-md5",
        ],
        compress: ["none", "zlib@openssh.com", "zlib"],
      },
    };

    if (resolvedCredentials.authType === "none") {
      // no credentials needed
    } else if (resolvedCredentials.authType === "password") {
      if (!resolvedCredentials.password) {
        sshLogger.error(
          "Password authentication requested but no password provided",
        );
        ws.send(
          JSON.stringify({
            type: "error",
            message:
              "Password authentication requested but no password provided",
          }),
        );
        return;
      }

      if (!hostConfig.forceKeyboardInteractive) {
        connectConfig.password = resolvedCredentials.password;
      }
      sendLog("auth", "info", "Using password authentication");
    } else if (
      resolvedCredentials.authType === "key" &&
      resolvedCredentials.key
    ) {
      sendLog("auth", "info", "Using SSH key authentication");
      try {
        if (
          !resolvedCredentials.key.includes("-----BEGIN") ||
          !resolvedCredentials.key.includes("-----END")
        ) {
          throw new Error("Invalid private key format");
        }

        const cleanKey = resolvedCredentials.key
          .trim()
          .replace(/\r\n/g, "\n")
          .replace(/\r/g, "\n");

        connectConfig.privateKey = Buffer.from(cleanKey, "utf8");

        if (resolvedCredentials.keyPassword) {
          connectConfig.passphrase = resolvedCredentials.keyPassword;
        }

        if (resolvedCredentials.password) {
          connectConfig.password = resolvedCredentials.password;
        }

        // Apply CA-signed certificate if one is stored in the credential
        if (
          resolvedCredentials.certPublicKey &&
          resolvedCredentials.certPublicKey.trim()
        ) {
          try {
            const { setupCACertAuth } = await import("./opkssh-cert-auth.js");
            await setupCACertAuth(
              connectConfig,
              sshConn,
              connectConfig.privateKey as Buffer,
              resolvedCredentials.certPublicKey,
              username,
              resolvedCredentials.keyPassword,
            );
            sendLog("auth", "info", "CA certificate authentication configured");
            sshLogger.info("CA cert auth configured", {
              operation: "ca_cert_auth_configured",
              userId,
              hostId: id,
            });
          } catch (certError) {
            sendLog(
              "auth",
              "warning",
              "CA certificate setup failed – falling back to key-only auth",
            );
            sshLogger.warn("CA cert auth setup failed", {
              operation: "ca_cert_auth_setup_failed",
              userId,
              hostId: id,
              error:
                certError instanceof Error
                  ? certError.message
                  : String(certError),
            });
          }
        }
      } catch (keyError) {
        sshLogger.error("SSH key format error: " + keyError.message);
        ws.send(
          JSON.stringify({
            type: "error",
            message: "SSH key format error: Invalid private key format",
          }),
        );
        return;
      }
    } else if (resolvedCredentials.authType === "key") {
      sendLog(
        "auth",
        "error",
        "SSH key authentication requested but no key provided",
      );
      sshLogger.error("SSH key authentication requested but no key provided");
      ws.send(
        JSON.stringify({
          type: "error",
          message: "SSH key authentication requested but no key provided",
        }),
      );
      return;
    } else if (resolvedCredentials.authType === "opkssh") {
      sendLog("auth", "info", "Using OPKSSH certificate authentication");
      try {
        const { getOPKSSHToken } = await import("./opkssh-auth.js");
        const token = await getOPKSSHToken(userId, id);

        if (!token) {
          sendLog(
            "auth",
            "info",
            "No valid OPKSSH token found, requesting authentication",
          );
          ws.send(
            JSON.stringify({
              type: "opkssh_auth_required",
              hostId: id,
            }),
          );
          return;
        }

        sendLog("auth", "info", "Using cached OPKSSH certificate");

        const { setupOPKSSHCertAuth } = await import("./opkssh-cert-auth.js");
        await setupOPKSSHCertAuth(connectConfig, sshConn, token, username);
      } catch (opksshError) {
        sshLogger.error("OPKSSH authentication error", opksshError, {
          operation: "opkssh_auth_error",
          userId,
          hostId: id,
        });
        ws.send(
          JSON.stringify({
            type: "error",
            message:
              "OPKSSH authentication failed: " +
              (opksshError instanceof Error
                ? opksshError.message
                : "Unknown error"),
          }),
        );
        return;
      }
    } else {
      sendLog("auth", "info", "Using keyboard-interactive authentication");
      sshLogger.error("No valid authentication method provided");
      ws.send(
        JSON.stringify({
          type: "error",
          message: "No valid authentication method provided",
        }),
      );
      return;
    }

    if (
      hostConfig.terminalConfig?.agentForwarding &&
      connectConfig.privateKey
    ) {
      try {
        const parsed = ssh2Utils.parseKey(
          connectConfig.privateKey as Buffer,
          connectConfig.passphrase as string | undefined,
        );
        if (parsed && !(parsed instanceof Error)) {
          connectConfig.agent = new MemoryAgent(parsed);
          connectConfig.agentForward = true;
          sendLog("auth", "info", "SSH agent forwarding enabled");
        }
      } catch {
        sshLogger.warn("Failed to set up agent forwarding", {
          operation: "agent_forward_setup",
          hostId: id,
        });
      }
    }

    if (
      hostConfig.portKnockSequence &&
      hostConfig.portKnockSequence.length > 0
    ) {
      try {
        sshLogger.info(
          `Port knocking ${ip} (${hostConfig.portKnockSequence.length} ports)`,
          { operation: "port_knock", hostId: hostConfig.id },
        );
        await performPortKnocking(ip, hostConfig.portKnockSequence);
      } catch {
        sshLogger.warn("Port knocking failed, attempting connection anyway", {
          operation: "port_knock",
          hostId: hostConfig.id,
        });
      }
    }

    const proxyConfig: SOCKS5Config | null =
      hostConfig.useSocks5 &&
      (hostConfig.socks5Host ||
        (hostConfig.socks5ProxyChain &&
          (hostConfig.socks5ProxyChain as ProxyNode[]).length > 0))
        ? {
            useSocks5: hostConfig.useSocks5,
            socks5Host: hostConfig.socks5Host,
            socks5Port: hostConfig.socks5Port,
            socks5Username: hostConfig.socks5Username,
            socks5Password: hostConfig.socks5Password,
            socks5ProxyChain: hostConfig.socks5ProxyChain as ProxyNode[],
          }
        : null;

    const hasJumpHosts =
      hostConfig.jumpHosts &&
      hostConfig.jumpHosts.length > 0 &&
      hostConfig.userId;

    // Cloudflare Tunnel: connect via WebSocket proxy
    const cfConfig = hostConfig.terminalConfig as
      | Record<string, unknown>
      | undefined;
    if (cfConfig?.cfAccessClientId && cfConfig?.cfAccessClientSecret) {
      try {
        const WebSocket = (await import("ws")).default;
        const cfHostname = (cfConfig.cfTunnelHostname as string) || ip;
        const wsUrl = `wss://${cfHostname}/cdn-cgi/access/ssh-connect`;
        const cfWs = new WebSocket(wsUrl, {
          headers: {
            "CF-Access-Client-Id": cfConfig.cfAccessClientId as string,
            "CF-Access-Client-Secret": cfConfig.cfAccessClientSecret as string,
          },
        });

        await new Promise<void>((resolve, reject) => {
          cfWs.on("open", () => resolve());
          cfWs.on("error", (err) => reject(err));
          setTimeout(
            () => reject(new Error("Cloudflare tunnel timeout")),
            30000,
          );
        });

        const { Duplex } = await import("stream");
        const duplexStream = new Duplex({
          read() {},
          write(chunk, _encoding, callback) {
            cfWs.send(chunk, callback);
          },
        });
        cfWs.on("message", (data) => duplexStream.push(data));
        cfWs.on("close", () => duplexStream.push(null));

        connectConfig.sock =
          duplexStream as unknown as typeof connectConfig.sock;
        sendLog("handshake", "info", "Connected via Cloudflare Tunnel");
      } catch (cfError) {
        sshLogger.error("Cloudflare tunnel connection failed", cfError, {
          operation: "cf_tunnel_connect",
          hostId: id,
        });
        ws.send(
          JSON.stringify({
            type: "error",
            message:
              "Cloudflare tunnel connection failed: " +
              (cfError instanceof Error ? cfError.message : "Unknown error"),
          }),
        );
        cleanupAuthState(connectionTimeout);
        return;
      }
    }

    if (hasJumpHosts) {
      try {
        const jumpClient = await createJumpHostChain(
          hostConfig.jumpHosts!,
          hostConfig.userId!,
          proxyConfig,
        );

        if (!jumpClient) {
          sshLogger.error("Failed to establish jump host chain");
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Failed to connect through jump hosts",
            }),
          );
          if (currentSessionId) {
            sessionManager.destroySession(currentSessionId);
            currentSessionId = null;
          }
          cleanupAuthState(connectionTimeout);
          return;
        }
        lastJumpClient = jumpClient;

        jumpClient.forwardOut("127.0.0.1", 0, ip, port, (err, stream) => {
          if (err) {
            sshLogger.error("Failed to forward through jump host", err, {
              operation: "ssh_jump_forward",
              hostId: id,
              ip,
              port,
            });
            ws.send(
              JSON.stringify({
                type: "error",
                message: "Failed to forward through jump host: " + err.message,
              }),
            );
            jumpClient.end();
            if (currentSessionId) {
              sessionManager.destroySession(currentSessionId);
              currentSessionId = null;
            }
            cleanupAuthState(connectionTimeout);
            return;
          }

          connectConfig.sock = stream;
          sendLog(
            "handshake",
            "info",
            "Starting SSH session through jump host" +
              (proxyConfig ? " (via proxy)" : ""),
          );
          sendLog("auth", "info", `Authenticating as ${username}`);
          sshLogger.info("Initiating SSH connection", {
            operation: "terminal_ssh_connect_attempt",
            sessionId,
            userId,
            hostId: id,
            ip,
            port,
            username,
            authType: resolvedCredentials.authType,
            viaProxy: !!proxyConfig,
          });
          sshConn.connect(connectConfig);
        });
      } catch (error) {
        sshLogger.error("Jump host error", error, {
          operation: "ssh_jump_host",
          hostId: id,
        });
        ws.send(
          JSON.stringify({
            type: "error",
            message: "Failed to connect through jump hosts",
          }),
        );
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState(connectionTimeout);
        return;
      }
    } else if (proxyConfig) {
      try {
        const proxySocket = await createSocks5Connection(ip, port, proxyConfig);
        if (proxySocket) {
          connectConfig.sock = proxySocket;
        }
      } catch (proxyError) {
        sshLogger.error("Proxy connection failed", proxyError, {
          operation: "proxy_connect",
          hostId: id,
          proxyHost: hostConfig.socks5Host,
          proxyPort: hostConfig.socks5Port || 1080,
        });
        ws.send(
          JSON.stringify({
            type: "error",
            message:
              "Proxy connection failed: " +
              (proxyError instanceof Error
                ? proxyError.message
                : "Unknown error"),
          }),
        );
        if (currentSessionId) {
          sessionManager.destroySession(currentSessionId);
          currentSessionId = null;
        }
        cleanupAuthState(connectionTimeout);
        return;
      }
      sendLog("handshake", "info", "Starting SSH session (via proxy)");
      sendLog("auth", "info", `Authenticating as ${username}`);
      sshLogger.info("Initiating SSH connection", {
        operation: "terminal_ssh_connect_attempt",
        sessionId,
        userId,
        hostId: id,
        ip,
        port,
        username,
        authType: resolvedCredentials.authType,
        viaProxy: true,
      });
      sshConn.connect(connectConfig);
    } else {
      sendLog("handshake", "info", "Starting SSH session");
      sendLog("auth", "info", `Authenticating as ${username}`);

      sshLogger.info("Initiating SSH connection", {
        operation: "terminal_ssh_connect_attempt",
        sessionId,
        userId,
        hostId: id,
        ip,
        port,
        username,
        authType: resolvedCredentials.authType,
      });
      sshConn.connect(connectConfig);
    }
  }

  function handleResize(data: ResizeData) {
    const resizeStream =
      sessionManager.getSession(currentSessionId)?.sshStream ?? sshStream;
    if (resizeStream && resizeStream.setWindow) {
      resizeStream.setWindow(data.rows, data.cols, data.rows, data.cols);
      const session = sessionManager.getSession(currentSessionId);
      if (session) {
        session.cols = data.cols;
        session.rows = data.rows;
      }
      ws.send(
        JSON.stringify({ type: "resized", cols: data.cols, rows: data.rows }),
      );
    }
  }

  function cleanupAuthState(timeoutId?: NodeJS.Timeout) {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }

    if (totpTimeout) {
      clearTimeout(totpTimeout);
      totpTimeout = null;
    }

    if (warpgateAuthTimeout) {
      clearTimeout(warpgateAuthTimeout);
      warpgateAuthTimeout = null;
    }

    sshStream = null;
    sshConn = null;
    lastJumpClient = null;

    resetConnectionState();
    isCleaningUp = false;
    isAwaitingAuthCredentials = false;
  }

  // Note: PTY-level keepalive (writing \x00 to the stream) was removed.
  // It was causing ^@ characters to appear in terminals with echoctl enabled.
  // SSH-level keepalive is configured via connectConfig (keepaliveInterval,
  // keepaliveCountMax, tcpKeepAlive), which handles connection health monitoring
  // without producing visible output on the terminal.
  //
  // See: https://github.com/Skynet-SSH/Support/issues/232
  // See: https://github.com/Skynet-SSH/Support/issues/309
});
