/**
 * agent-services/engine/engine.ts — turns a machine's service request into
 * its answer.
 *
 * submit(), per request, as it arrives (http/routes.ts):
 *   service lookup → switched on for this machine? → input schema →
 *   attachments → enqueue
 * Any failure there is answered straight away (malformed, unknown_service,
 * not_enabled, queue_full) without queueing.
 *
 * Queued job, per request:
 *   TTL → settings and keys from the stores (not_configured when a required
 *   one is missing) → acting user + their keys (services with userSecrets)
 *   and their connected account (services with account) → rate limit →
 *   handle() → write response
 *
 * A send that would reach someone outside the organisation is held for the
 * person's press while the instance holds them (ctx.outside, see
 * ../outside-sends/). On Send, runHeld() runs the same request again from
 * the start; it goes only if it still describes itself exactly as the card
 * showed it.
 *
 * Core handlers (identity-reactivate) ride the same requests but are the
 * app's own machinery, not services: never switched, never recorded. Every
 * service answer is recorded (agent-services/admin/usage.ts).
 *
 * Every submitted request resolves to exactly one answer; submit() never
 * rejects.
 */

import { systemLogger } from "../../utils/logger.js";
import {
  attachmentError,
  buildResponse,
  engineFailure,
  type EngineFailure,
  type IncomingRequest,
  type WireResponse,
} from "./protocol.js";
import { JobQueue } from "./queue.js";
import { createTokenBucket, type TokenBucket } from "./token-bucket.js";
import type {
  ActingUser,
  ConnectedAccount,
  EngineErrorCode,
  OutsideSendGate,
  ServiceAttachment,
  ServiceContext,
  ServiceDefinition,
  ServiceOutputFile,
  ServiceResult,
} from "./types.js";
import { carriedSlot, describeError, fingerprint, reachesOutside, shownSend, type ShownSend } from "../outside-sends/describe.js";

export interface RequestHost {
  id: string;
  idNum: number;
  /** The machine behind the host row, named as in admin/machines.ts; grants are per machine. */
  machineId: string;
}

export type ActingUserResolution =
  | { ok: true; user: ActingUser }
  | {
      ok: false;
      code: "ambiguous_user" | "unknown_user" | "not_permitted";
      message: string;
    };

/** Holding outside sends for the person's press (../outside-sends/). */
export interface OutsideSendsDeps {
  /** Whether the instance holds outside sends now. */
  holding(): Promise<boolean>;
  /** Keep this send for the person. The answer for the agent: held, or why it can't be. */
  hold(h: {
    service: string;
    host: RequestHost;
    conversation: string | undefined;
    asUser: string | undefined;
    user: ActingUser;
    input: unknown;
    attachments: Record<string, ServiceAttachment>;
    /** Files that go along from elsewhere, kept so the person can open them. */
    carried: Record<string, ServiceAttachment>;
    shown: ShownSend;
    fingerprint: string;
  }): Promise<ServiceResult<never>>;
}

/** A held send the person pressed Send on, to run again. */
export interface ApprovedRun {
  /** The held send's id, for logs. */
  id: string;
  service: string;
  /** The person it acts for, and pressed Send. */
  userId: string;
  asUser: string | undefined;
  input: unknown;
  attachments: Record<string, ServiceAttachment>;
  /** What the card showed. */
  fingerprint: string;
}

export interface EngineDeps {
  /** The services: switched per machine, set up in Admin → Services. */
  services: readonly ServiceDefinition[];
  /** The app's own request handlers: answered for every machine, never listed. */
  coreHandlers?: readonly ServiceDefinition[];
  /** Whether `service` is switched on for `machineId`. */
  isEnabled(service: string, machineId: string): Promise<boolean>;
  /** A service's instance key from the key store, or null. */
  getKey(service: string, name: string): Promise<string | null>;
  /** A service's settings, defaults applied ("" when unset). */
  getSettings(def: ServiceDefinition): Promise<Record<string, string>>;
  /** Called once per service response. Must not throw. */
  recordUsage?: (r: {
    service: string;
    machineId: string;
    hostId: number;
    ok: boolean;
    code: string | null;
    fault: boolean;
    /** The named connection the request used, if it opened one. */
    connectionId?: number | null;
  }) => Promise<void>;
  /**
   * For services that declare `connections`: how many the service has in
   * all, and the ones `machineId` may use. Required if any service does.
   */
  connectionsFor?: (
    service: string,
    machineId: string,
  ) => Promise<{ total: number; mine: Array<{ id: number; name: string; note: string | null }> }>;
  /** A named connection's value (its key), or null when unset. */
  connectionValue?: (service: string, id: number) => Promise<string | null>;
  /**
   * Work out which user a request from `hostIdNum` acts for, optionally
   * named by the envelope's `as_user`. Required if any service declares
   * userSecrets.
   */
  resolveActingUser?: (
    hostIdNum: number,
    asUser: string | undefined,
  ) => Promise<ActingUserResolution>;
  /** Decrypted per-user secret, or null when none is stored. */
  loadUserSecret?: (
    userId: string,
    service: string,
    name: string,
  ) => Promise<string | null>;
  /**
   * The acting user's connected account for a service that declares
   * `account` (agent-services/accounts/), or why it can't be used. Required
   * if any service declares account.
   */
  openAccount?: (
    user: ActingUser,
    def: ServiceDefinition,
  ) => Promise<
    | { ok: true; account: ConnectedAccount }
    | { ok: false; code: EngineErrorCode; message: string }
  >;
  now?: () => number;
  createTokenBucket?: (rpm: number) => TokenBucket;
  /** Absent: outside sends are never held (tests, and engines built without them). */
  outsideSends?: OutsideSendsDeps;
  /**
   * Most attachment bytes held by queued and running requests, across every
   * service (default MAX_HELD_ATTACHMENT_BYTES). Past it, new requests with
   * attachments are refused as queue_full.
   */
  maxHeldAttachmentBytes?: number;
}

/** A request's answer: the response body and any output files it names. */
export interface ServiceAnswer {
  body: WireResponse;
  files: ServiceOutputFile[];
}

export interface AgentServiceEngine {
  /** Validate, queue and run one request. Resolves with its answer; never rejects. */
  submit(host: RequestHost, request: IncomingRequest): Promise<ServiceAnswer>;
  /**
   * Run a held send again after the person pressed Send. It goes only if it
   * still describes itself as the card did; otherwise the answer is
   * changed_since_shown. Never rejects.
   */
  runHeld(host: RequestHost, run: ApprovedRun): Promise<ServiceAnswer>;
  /** Stop starting new jobs. Running handlers finish. */
  stop(): void;
  queueSnapshot(): Record<string, { pending: number; running: number }>;
}

const DEFAULT_MAX_QUEUE_DEPTH = 1000;
/** Usage code of a successful send the person approved (admin/usage.ts counts it). */
export const SENT_AFTER_APPROVAL = "sent_after_approval";
/** Attachments wait in memory; this bounds them on a small host. */
/** Room for two of the largest files a service takes (250 MB) plus smaller ones. */
export const MAX_HELD_ATTACHMENT_BYTES = 640 * 1024 * 1024;
const USER_SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

interface ServiceRuntime {
  def: ServiceDefinition;
  /** A core handler: no switch, no usage record. */
  core: boolean;
  queue: JobQueue;
  bucket: TokenBucket | null;
}

/** Engine-produced codes that mean the service's own setup or provider is at fault. */
const ENGINE_FAULT_CODES = new Set(["internal", "account_unavailable"]);

/** What an admin does to fix a missing key or setting. */
const ADMIN_FIX = "an admin can set it up in Admin → Services";

export function createAgentServiceEngine(deps: EngineDeps): AgentServiceEngine {
  const now = deps.now ?? (() => Date.now());
  const makeBucket = deps.createTokenBucket ?? createTokenBucket;
  const maxHeldBytes = deps.maxHeldAttachmentBytes ?? MAX_HELD_ATTACHMENT_BYTES;
  let heldBytes = 0;

  const runtimes = new Map<string, ServiceRuntime>();
  const all = [
    ...deps.services.map((def) => ({ def, core: false })),
    ...(deps.coreHandlers ?? []).map((def) => ({ def, core: true })),
  ];
  for (const { def, core } of all) {
    if (runtimes.has(def.name))
      throw new Error(`duplicate agent service: ${def.name}`);
    for (const name of Object.keys(def.userSecrets ?? {})) {
      if (!USER_SECRET_NAME_RE.test(name)) {
        throw new Error(
          `${def.name}: user secret name must be UPPER_SNAKE: ${name}`,
        );
      }
      if (!deps.resolveActingUser || !deps.loadUserSecret) {
        throw new Error(
          `${def.name} declares userSecrets but the engine has no user secret store`,
        );
      }
    }
    if (def.account && (!deps.resolveActingUser || !deps.openAccount)) {
      throw new Error(
        `${def.name} declares account but the engine has no connected accounts`,
      );
    }
    if (def.connections) {
      if (!deps.connectionsFor || !deps.connectionValue) {
        throw new Error(`${def.name} declares connections but the engine has no connection store`);
      }
      if (!/^[a-z][a-z_]{0,30}$/.test(def.connections.noun)) {
        throw new Error(`${def.name}: connections.noun must be lower-case letters, e.g. "database"`);
      }
    }
    const rpm = def.rateLimitPerMinute?.();
    runtimes.set(def.name, {
      def,
      core,
      bucket: rpm !== undefined ? makeBucket(Math.max(1, rpm)) : null,
      queue: new JobQueue({
        concurrency: def.concurrency ?? 1,
        maxDepth: def.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH,
        onJobError: (err) =>
          systemLogger.error("agent-services: job escaped its error handling", {
            operation: "agent_services_job_error",
            service: def.name,
            error: err instanceof Error ? err.message : String(err),
          }),
      }),
    });
  }

  async function respond(
    host: RequestHost,
    id: string,
    service: string | null,
    result: ServiceResult | EngineFailure,
    connectionId: number | null = null,
    approved = false,
  ): Promise<ServiceAnswer> {
    const rt = service ? runtimes.get(service) : undefined;
    if (rt && !rt.core && deps.recordUsage) {
      // A send the person approved is counted apart from ordinary successes.
      const code = result.ok === true ? (approved ? SENT_AFTER_APPROVAL : null) : result.code;
      await deps.recordUsage({
        service: rt.def.name,
        machineId: host.machineId,
        hostId: host.idNum,
        ok: result.ok === true,
        code,
        connectionId,
        fault:
          code !== null &&
          (ENGINE_FAULT_CODES.has(code) || (rt.def.faultCodes ?? []).includes(code)),
      });
    }
    const files = result.ok === true ? (result.files ?? []) : [];
    systemLogger.info("agent-services: answered", {
      operation: "agent_services_respond",
      service,
      requestId: id,
      fleetHostId: host.id,
      machineId: host.machineId,
      ok: result.ok,
      code: result.ok === true ? undefined : result.code,
      files: files.length,
    });
    return { body: buildResponse(service, result, files), files };
  }

  /** Null if the service is on for the host's machine; else the refusal. */
  async function refusedAsOff(
    host: RequestHost,
    id: string,
    service: string,
  ): Promise<ServiceAnswer | null> {
    let enabled: boolean;
    try {
      enabled = await deps.isEnabled(service, host.machineId);
    } catch (err) {
      return respond(
        host,
        id,
        service,
        engineFailure(
          "internal",
          `switch lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
    if (enabled) return null;
    return respond(
      host,
      id,
      service,
      engineFailure(
        "not_enabled",
        `${service} isn't switched on for this machine; an admin can switch it on in Admin → Services`,
      ),
    );
  }

  async function runJob(
    rt: ServiceRuntime,
    host: RequestHost,
    id: string,
    receivedAt: number,
    input: unknown,
    attachments: Record<string, ServiceAttachment>,
    asUser: string | undefined,
    conversation: string | undefined,
    approved: ApprovedRun | null = null,
  ): Promise<ServiceAnswer> {
    const { def } = rt;
    // The named connection the handler opened, recorded with its outcome.
    let usedConnection: number | null = null;
    const answer = (result: ServiceResult | EngineFailure) =>
      respond(host, id, def.name, result, usedConnection, approved !== null);

    if (now() > receivedAt + def.ttlMs) {
      return answer(
        engineFailure("expired", "request expired before it could run"),
      );
    }

    // Switched off while it waited in the queue: don't run it.
    if (!rt.core) {
      const off = await refusedAsOff(host, id, def.name);
      if (off) return off;
    }

    const notConfigured = (what: string) =>
      answer(
        engineFailure(
          "not_configured",
          `${def.name} isn't set up yet: it needs ${what}; ${ADMIN_FIX}`,
        ),
      );
    const lookupFailed = (what: string, err: unknown) =>
      answer(
        engineFailure(
          "internal",
          `${what} lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );

    let settings: Record<string, string>;
    try {
      settings = await deps.getSettings(def);
    } catch (err) {
      return lookupFailed("settings", err);
    }
    for (const [name, spec] of Object.entries(def.settings ?? {})) {
      if (spec.required && !settings[name]) {
        return notConfigured(`a choice of ${spec.label.toLowerCase()}`);
      }
    }

    const secrets: Record<string, string> = {};
    for (const [name, spec] of Object.entries(def.secrets ?? {})) {
      const needed = spec.neededWhen?.(settings) ?? true;
      let value: string | null;
      try {
        value = await deps.getKey(def.name, name);
      } catch (err) {
        if (needed) {
          // The reason (an AWS refusal or outage) names the store's path,
          // role and encryption key: for admins, not agents.
          systemLogger.warn("agent-services: a needed key couldn't be read", {
            operation: "agent_services_key_unreadable",
            service: def.name,
            name,
            error: err instanceof Error ? err.message : String(err),
          });
          return answer(
            engineFailure(
              "internal",
              `${def.name} can't read its keys right now; an admin can see why in Admin → Services`,
            ),
          );
        }
        // A key these settings don't use can't fail the request.
        systemLogger.warn("agent-services: unused key couldn't be read", {
          operation: "agent_services_unused_key_unreadable",
          service: def.name,
          name,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      if (value) {
        secrets[name] = value;
      } else if (needed) {
        return notConfigured(`its ${spec.label}`);
      }
    }

    let user: ActingUser | undefined;
    const userSecrets: Record<string, string> = {};
    const userSecretSpecs = Object.entries(def.userSecrets ?? {});
    let account: ConnectedAccount | undefined;
    if (userSecretSpecs.length > 0 || def.account) {
      let resolution: ActingUserResolution;
      try {
        resolution = await deps.resolveActingUser!(host.idNum, asUser);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return answer(
          engineFailure("internal", `user lookup failed: ${message}`),
        );
      }
      if (resolution.ok === false) {
        return answer(engineFailure(resolution.code, resolution.message));
      }
      user = resolution.user;
      if (approved && user.id !== approved.userId) {
        return answer(engineFailure("not_permitted", "this send now acts for someone else than the person who approved it; nothing was sent"));
      }
      for (const [name, spec] of userSecretSpecs) {
        let value: string | null;
        try {
          value = await deps.loadUserSecret!(user.id, def.name, name);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return answer(
            engineFailure("internal", `secret lookup failed: ${message}`),
          );
        }
        if (!value && spec.fallbackKey)
          value = secrets[spec.fallbackKey] || null;
        if (!value) {
          return answer(
            engineFailure(
              "no_user_secret",
              `${user.username} has no ${spec.label} for ${def.name}; an admin can set it for them in Admin → Services`,
            ),
          );
        }
        userSecrets[name] = value;
      }
      if (def.account) {
        let opened: Awaited<ReturnType<NonNullable<EngineDeps["openAccount"]>>>;
        try {
          opened = await deps.openAccount!(user, def);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          systemLogger.warn("agent-services: connected account lookup failed", {
            operation: "agent_services_account_lookup_failed",
            service: def.name,
            requestId: id,
            error: message,
          });
          return answer(engineFailure("internal", "the connected account couldn't be read"));
        }
        if (opened.ok === false) {
          return answer(engineFailure(opened.code, opened.message));
        }
        account = opened.account;
      }
    }

    let connections: ServiceContext["connections"];
    if (def.connections) {
      const spec = def.connections;
      let found: Awaited<ReturnType<NonNullable<EngineDeps["connectionsFor"]>>>;
      try {
        found = await deps.connectionsFor!(def.name, host.machineId);
      } catch (err) {
        // The reason may name the key store's path: for admins, not agents.
        systemLogger.warn("agent-services: connections couldn't be read", {
          operation: "agent_services_connections_unreadable",
          service: def.name,
          error: err instanceof Error ? err.message : String(err),
        });
        return answer(engineFailure("internal", `${def.name} can't read its ${spec.noun}s right now; an admin can see why in Admin → Services`));
      }
      if (found.total === 0) return notConfigured(`at least one ${spec.noun}`);
      const mine = found.mine;
      const available = mine.map((c) => ({ name: c.name, note: c.note }));
      const refuse = (code: string, message: string) => ({
        ok: false as const,
        result: { ok: false as const, code, message, details: { available } },
      });
      connections = {
        available,
        async open(name) {
          if (mine.length === 0) {
            return refuse(`no_${spec.noun}s`, `this machine hasn't been given any ${spec.noun}s; ${ADMIN_FIX}`);
          }
          let pick: (typeof mine)[number] | undefined;
          if (name === undefined || name.trim() === "") {
            if (mine.length > 1) {
              return refuse(`choose_${spec.noun}`, `name the ${spec.noun} to use: one of ${mine.map((c) => c.name).join(", ")}`);
            }
            pick = mine[0];
          } else {
            pick = mine.find((c) => c.name.toLowerCase() === name.trim().toLowerCase());
            if (!pick) {
              return refuse(`unknown_${spec.noun}`, `this machine can't use a ${spec.noun} called "${name}"; it can use ${mine.map((c) => c.name).join(", ")}`);
            }
          }
          usedConnection = pick.id;
          const value = await deps.connectionValue!(def.name, pick.id);
          if (!value) {
            return refuse("not_configured", `the ${spec.noun} ${pick.name} has no ${spec.valueLabel.toLowerCase()} yet; ${ADMIN_FIX}`);
          }
          return { ok: true, name: pick.name, value };
        },
      };
    }

    if (rt.bucket) await rt.bucket.acquire();

    const logContext = {
      service: def.name,
      requestId: id,
      fleetHostId: host.id,
      ...(user ? { actingUser: user.username } : {}),
    };
    const outside = outsideGate(def, host, user, input, attachments, asUser, conversation, approved);
    const ctx: ServiceContext = {
      requestId: id,
      host,
      ...(conversation !== undefined ? { conversation } : {}),
      attachments,
      secrets,
      settings,
      user,
      userSecrets,
      account,
      connections,
      outside,
      now,
      log: {
        info: (m, c) =>
          systemLogger.info(`${def.name}: ${m}`, { ...logContext, ...c }),
        warn: (m, c) =>
          systemLogger.warn(`${def.name}: ${m}`, { ...logContext, ...c }),
      },
    };

    let result: ServiceResult;
    try {
      result = await def.handle(input, ctx);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      systemLogger.error("agent-services: handler threw", {
        operation: "agent_services_handler_threw",
        ...logContext,
        error: message,
      });
      result = engineFailure("internal", message);
    }
    return answer(result);
  }

  /** ctx.outside for one run: holds outside sends, or, on an approved run, lets through only what the card showed. */
  function outsideGate(
    def: ServiceDefinition,
    host: RequestHost,
    user: ActingUser | undefined,
    input: unknown,
    attachments: Record<string, ServiceAttachment>,
    asUser: string | undefined,
    conversation: string | undefined,
    approved: ApprovedRun | null,
  ): OutsideSendGate {
    let checks = 0;
    return {
      async active() {
        if (approved) return true;
        return deps.outsideSends ? deps.outsideSends.holding() : false;
      },
      async check(send) {
        checks++;
        // Switched off, or nobody outside: exactly as before, nothing described.
        if (!approved && (!deps.outsideSends || !reachesOutside(send) || !(await deps.outsideSends.holding()))) return null;
        const problem = describeError(send, attachments);
        if (problem) {
          systemLogger.error("agent-services: a service described a send wrongly", {
            operation: "agent_services_outside_describe_error",
            service: def.name,
            problem,
          });
          return engineFailure("internal", `${def.name} couldn't describe this send (${problem}); nothing was sent`);
        }
        const shown = shownSend(send, attachments);
        if (approved) {
          // One send per request, and only the one the person saw.
          if (checks > 1 || fingerprint(shown) !== approved.fingerprint) {
            systemLogger.info("agent-services: approved send changed since it was shown", {
              operation: "agent_services_outside_changed",
              service: def.name,
              heldId: approved.id,
            });
            return engineFailure(
              "changed_since_shown",
              "what this would send now isn't what the person approved (the recipients, the text or the files changed since the card was shown); nothing was sent",
            );
          }
          return null;
        }
        if (!user) return engineFailure("internal", `${def.name} sends outside the organisation without acting for anyone`);
        const carried: Record<string, ServiceAttachment> = {};
        (send.carriedFiles ?? []).forEach((f, i) => {
          const slot = carriedSlot(i);
          carried[slot] = { filename: `${slot}.${f.ext}`, ext: f.ext, bytes: f.bytes };
        });
        return deps.outsideSends!.hold({ service: def.name, host, conversation, asUser, user, input, attachments, carried, shown, fingerprint: fingerprint(shown) });
      },
    };
  }

  async function submitOne(
    host: RequestHost,
    request: IncomingRequest,
  ): Promise<ServiceAnswer> {
    const { id } = request;
    const receivedAt = now();
    const rt = runtimes.get(request.service);
    if (!rt) {
      return respond(
        host,
        id,
        request.service,
        engineFailure(
          "unknown_service",
          `no agent service named "${request.service}"`,
        ),
      );
    }
    const { def } = rt;
    if (!rt.core) {
      const off = await refusedAsOff(host, id, def.name);
      if (off) return off;
    }
    const malformed = (message: string) =>
      respond(host, id, def.name, engineFailure("malformed", message));

    const input = def.input.safeParse(request.input);
    if (!input.success) {
      const issue = input.error.issues[0];
      const where =
        issue && issue.path.length > 0 ? issue.path.join(".") : "input";
      return malformed(`${where}: ${issue?.message ?? "invalid"}`);
    }

    const specs = def.attachments ?? {};
    const attachments: Record<string, ServiceAttachment> = {};
    for (const [slot, file] of Object.entries(request.attachments)) {
      const spec = specs[slot];
      if (!spec) return malformed(`unexpected attachment: ${slot}`);
      const problem = attachmentError(slot, file, spec);
      if (problem) return malformed(problem);
      attachments[slot] = {
        filename: `${slot}.${file.ext}`,
        ext: file.ext,
        bytes: file.bytes,
      };
    }
    for (const [slot, spec] of Object.entries(specs)) {
      if (spec.required && !attachments[slot])
        return malformed(`attachment ${slot} is required`);
    }

    const bytes = Object.values(attachments).reduce(
      (n, a) => n + a.bytes.byteLength,
      0,
    );
    if (bytes > 0 && heldBytes + bytes > maxHeldBytes) {
      systemLogger.warn(
        "agent-services: too many attachment bytes waiting; refusing",
        {
          operation: "agent_services_attachment_budget_full",
          service: def.name,
          requestId: id,
          heldBytes,
          bytes,
        },
      );
      return respond(
        host,
        id,
        def.name,
        engineFailure(
          "queue_full",
          "too many large requests waiting, try again later",
        ),
      );
    }

    let resolveAnswer!: (a: ServiceAnswer) => void;
    const done = new Promise<ServiceAnswer>((r) => (resolveAnswer = r));
    heldBytes += bytes;
    const queued = rt.queue.enqueue({
      key: def.serializeBy?.(input.data),
      run: async () => {
        try {
          resolveAnswer(
            await runJob(
              rt,
              host,
              id,
              receivedAt,
              input.data,
              attachments,
              request.asUser,
              request.conversation,
            ).catch((err) =>
              respond(
                host,
                id,
                def.name,
                engineFailure(
                  "internal",
                  err instanceof Error ? err.message : String(err),
                ),
              ),
            ),
          );
        } finally {
          heldBytes -= bytes;
        }
      },
    });
    if (!queued) {
      heldBytes -= bytes;
      return respond(
        host,
        id,
        def.name,
        engineFailure("queue_full", "queue full, try again later"),
      );
    }
    systemLogger.info("agent-services: queued", {
      operation: "agent_services_queued",
      service: def.name,
      requestId: id,
      fleetHostId: host.id,
      attachments: Object.keys(attachments).length,
      ...rt.queue.snapshot(),
    });
    return done;
  }

  async function runHeldOne(host: RequestHost, run: ApprovedRun): Promise<ServiceAnswer> {
    const id = run.id;
    const rt = runtimes.get(run.service);
    if (!rt || rt.core) {
      return respond(host, id, run.service, engineFailure("unknown_service", `no agent service named "${run.service}"`));
    }
    const input = rt.def.input.safeParse(run.input);
    if (!input.success) {
      return respond(host, id, run.service, engineFailure("malformed", "the held request no longer fits this service"));
    }
    // Pressed sends' files count against the same memory budget as queued requests.
    const bytes = Object.values(run.attachments).reduce((n, a) => n + a.bytes.byteLength, 0);
    if (bytes > 0 && heldBytes + bytes > maxHeldBytes) {
      return respond(host, id, run.service, engineFailure("queue_full", "too many large requests waiting, try again later"));
    }
    heldBytes += bytes;
    let resolveAnswer!: (a: ServiceAnswer) => void;
    const done = new Promise<ServiceAnswer>((r) => (resolveAnswer = r));
    const queued = rt.queue.enqueue({
      key: rt.def.serializeBy?.(input.data),
      run: async () => {
        try {
          resolveAnswer(
            await runJob(rt, host, id, now(), input.data, run.attachments, run.asUser, undefined, run).catch((err) =>
              respond(host, id, run.service, engineFailure("internal", err instanceof Error ? err.message : String(err))),
            ),
          );
        } finally {
          heldBytes -= bytes;
        }
      },
    });
    if (!queued) {
      heldBytes -= bytes;
      return respond(host, id, run.service, engineFailure("queue_full", "queue full, try again later"));
    }
    return done;
  }

  return {
    async runHeld(host, run) {
      try {
        return await runHeldOne(host, run);
      } catch (err) {
        systemLogger.error("agent-services: running a held send threw", {
          operation: "agent_services_run_held_threw",
          heldId: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
        return { body: buildResponse(run.service, engineFailure("internal", err instanceof Error ? err.message : String(err))), files: [] };
      }
    },
    async submit(host, request) {
      try {
        return await submitOne(host, request);
      } catch (err) {
        systemLogger.error("agent-services: submit threw", {
          operation: "agent_services_submit_threw",
          requestId: request.id,
          fleetHostId: host.id,
          error: err instanceof Error ? err.message : String(err),
        });
        return {
          body: buildResponse(
            request.service,
            engineFailure(
              "internal",
              err instanceof Error ? err.message : String(err),
            ),
          ),
          files: [],
        };
      }
    },
    stop() {
      for (const rt of runtimes.values()) rt.queue.stop();
    },
    queueSnapshot() {
      const out: Record<string, { pending: number; running: number }> = {};
      for (const [name, rt] of runtimes) out[name] = rt.queue.snapshot();
      return out;
    },
  };
}
