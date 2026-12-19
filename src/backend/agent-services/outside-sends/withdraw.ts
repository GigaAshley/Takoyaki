/**
 * outside-sends/withdraw.ts — an agent takes back a send of its own that is
 * still waiting for the person (say, to send a corrected version instead).
 * Withdrawing can only ever stop a send, so the agent may do it alone; only
 * the machine and conversation that asked can withdraw it.
 *
 *   fleet-service call outside-send-withdraw --input '{"approval":"<id>"}'
 *
 * The app's own machinery, not a service: answered for every machine, never
 * switched or recorded.
 */

import { z } from "zod";
import { defineService } from "../engine/types.js";
import { withdraw } from "./held.js";

export default defineService({
  name: "outside-send-withdraw",
  title: "Withdraw a send waiting for approval",
  description:
    "An agent withdraws one of its own sends that is still waiting for the person's approval",
  input: z.strictObject({ approval: z.string().uuid() }),
  ttlMs: 60_000,
  concurrency: 4,
  async handle(input, ctx) {
    const machineId =
      (ctx.host as { machineId?: string }).machineId ?? ctx.host.id;
    return withdraw(input.approval, machineId, ctx.conversation);
  },
});
