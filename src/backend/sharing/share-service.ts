/**
 * share-service.ts — `fleet-service call share`: an agent changes who a
 * thing on its own machine is shared with, for the person who asked.
 *
 * The same change as the app's Shared with control (sharing-change.ts), done
 * as `asker`: a thing hidden from them answers `not_found`, and what the
 * change reaches that they can't see is counted, never named. Without
 * `"apply": true` it is a preview and nothing is written. `reachesFurther`
 * marks a change that does more than edit the one list asked about — the
 * agent asks the person before applying one of those.
 *
 * Not an agent service: the app's own machinery, answered for every machine
 * as a core handler (never switched, listed or recorded). Wired in
 * agent-services/boot.ts.
 *
 * Shape: .planning/campaigns/shared-machines-guide/shape-agent-sharing-command.md
 */

import { z } from "zod";
import { defineService, fail, ok, type ServiceResult } from "../agent-services/engine/types.js";
import { ShareError, type SharePlan } from "./sharing-plan.js";
import { HttpError } from "./host-conn.js";
import {
  parseChange,
  parseThing,
  visibleAfter,
  type Actor,
  type Change,
  type Loaded,
  type Target,
  type planSummary,
} from "./sharing-change.js";

type Summary = ReturnType<typeof planSummary>;

export interface ShareServiceDeps {
  /** Usernames of everyone with access to the machine behind host row `hostId`; null when they can't be read. */
  peopleOn(hostId: number): Promise<string[] | null>;
  /** Owner of host row `hostId`, or null when it's gone. */
  ownerOf(hostId: number): Promise<string | null>;
  preview(t: Target, change: Change, actor: Actor, people: string[]): Promise<{ plan: SharePlan; loaded: Loaded; summary: Summary }>;
  apply(
    t: Target,
    change: Change,
    actor: Actor,
    people: string[],
  ): Promise<{ control: { gone: true } | { ticked: string[] }; plan: SharePlan; summary: Summary }>;
}

const names = z.array(z.string().min(1)).max(100);

export const shareInput = z.strictObject({
  kind: z.enum(["agent", "role", "project", "app", "task"]),
  /** Agent name, role name, or a project's, sidebar app's or scheduled conversation's slug. */
  name: z.string().min(1).max(128),
  /** Username of the person the change is for. */
  asker: z.string().min(1).max(128),
  add: names.optional(),
  remove: names.optional(),
  /** Agent or scheduled conversation: also share the roles hiding it from the people added. */
  shareRoles: z.boolean().optional(),
  /** Agent or scheduled conversation: share the roles hiding it from these people already on its list. */
  shareRolesFor: names.optional(),
  /** Make the change; without it, only say what it would do. */
  apply: z.boolean().optional(),
});

/** Whether the plan does more than edit the one list asked about, or leaves something for the person to decide. */
function reachesFurther(plan: SharePlan, t: Target, askerLosesIt: boolean): boolean {
  return (
    askerLosesIt ||
    plan.writes.some((w) => w.kind !== t.kind || w.slug !== t.slug) ||
    plan.rolesToShare.length > 0 ||
    plan.stillHidden.length > 0 ||
    plan.keptShared.length > 0 ||
    plan.disappearing.length > 0
  );
}

export function createShareService(deps: ShareServiceDeps) {
  return defineService({
    name: "share",
    title: "Change who something is shared with",
    description: "Share or unshare an agent, role, project, sidebar app or scheduled conversation on the asking machine",
    input: shareInput,
    ttlMs: 2 * 60 * 1000,
    concurrency: 4,

    async handle(input, ctx): Promise<ServiceResult<Record<string, unknown>>> {
      const thing = parseThing(input.kind, input.name);
      if (typeof thing === "string") return fail("malformed", thing);
      const change = parseChange(input as Record<string, unknown>);
      if (typeof change === "string") return fail("malformed", change);
      const t: Target = { hostId: ctx.host.idNum, ...thing };

      const people = await deps.peopleOn(t.hostId);
      if (people === null) return fail("try_again", "couldn't read who uses this machine; try again in a moment");
      if (people.length < 2) return fail("not_shared", "only one person uses this machine; there is nothing to share");
      if (!people.includes(input.asker)) return fail("unknown_person", `${input.asker} isn't someone on this machine`);
      const userId = await deps.ownerOf(t.hostId);
      if (!userId) return fail("machine_unknown", "the server has no record of this machine");
      const actor: Actor = { userId, you: input.asker };

      try {
        if (input.apply !== true) {
          const { plan, loaded, summary } = await deps.preview(t, change, actor, people);
          const askerLosesIt = !visibleAfter(loaded.state, plan, t, input.asker);
          return ok({
            applied: false,
            changed: plan.writes.length > 0,
            reachesFurther: reachesFurther(plan, t, askerLosesIt),
            askerLosesIt,
            ...summary,
          });
        }
        const { control, plan, summary } = await deps.apply(t, change, actor, people);
        const askerLosesIt = "gone" in control;
        ctx.log.info("share: list changed by an agent", {
          requestId: ctx.requestId,
          hostId: ctx.host.id,
          conversation: ctx.conversation ?? null,
          asker: input.asker,
          kind: t.kind,
          writes: plan.writes.length,
        });
        return ok({
          applied: true,
          changed: plan.writes.length > 0,
          reachesFurther: reachesFurther(plan, t, askerLosesIt),
          askerLosesIt,
          ...summary,
          sharedWith: "gone" in control ? null : control.ticked,
        });
      } catch (err) {
        if (err instanceof ShareError) return fail(err.code, err.message);
        if (err instanceof HttpError) {
          if (err.status === 404 && err.message === "Host not found") {
            return fail("machine_unknown", "the server has no record of this machine");
          }
          if (err.status === 404) return fail("not_found", `no ${t.kind} ${t.slug} that ${input.asker} can see`);
          if (err.status === 504) return fail("machine_unreachable", "the server couldn't reach this machine");
          if (err.status === 503) return fail("try_again", "try again in a moment");
          return fail("share_failed", err.message);
        }
        throw err;
      }
    },
  });
}
