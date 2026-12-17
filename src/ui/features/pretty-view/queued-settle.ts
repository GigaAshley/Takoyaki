// Queued messages settle where the agent read them (shape-mid-turn-order).
//
// A message sent to a busy agent is written to the transcript twice: when it
// is queued, and again where the agent picks it up. Both copies reach the
// view. Until the pickup arrives the queued copy shows where it was sent;
// once it arrives, the queued copy is hidden and the message shows at the
// pickup. Live, reload and older-history loads all go through this one
// function, so they agree.
//
// Pairing: user messages by `pairKey`, identical ones in the order sent (the
// first queued copy pairs with the first later pickup); relay messages by
// `matrixEventId`. A pickup only settles a queued copy that comes before it.

type Settleable = {
  type: string;
  eventId: string;
  role?: string;
  queued?: true;
  pairKey?: string;
  matrixEventId?: string;
};

function pairingKey(m: Settleable): string | null {
  if (m.type === "relay_inbound") {
    return typeof m.matrixEventId === "string" && m.matrixEventId.length > 0
      ? `relay:${m.matrixEventId}`
      : null;
  }
  if ((m.type === "message" || m.type === "image") && m.role === "user" && m.pairKey) {
    return `user:${m.pairKey}`;
  }
  return null;
}

/** EventIds of queued copies whose pickup is in `messages` (oldest first). */
export function settledQueuedIds(messages: readonly Settleable[]): Set<string> {
  const settled = new Set<string>();
  const waiting = new Map<string, string[]>();
  for (const m of messages) {
    const key = pairingKey(m);
    if (key === null) continue;
    if (m.queued) {
      const list = waiting.get(key);
      if (list) list.push(m.eventId);
      else waiting.set(key, [m.eventId]);
      continue;
    }
    const list = waiting.get(key);
    const first = list?.shift();
    if (first !== undefined) settled.add(first);
  }
  return settled;
}

/** `messages` without the queued copies whose pickup has arrived. */
export function settleQueued<T extends Settleable>(messages: T[]): T[] {
  if (!messages.some((m) => m.queued)) return messages;
  const settled = settledQueuedIds(messages);
  if (settled.size === 0) return messages;
  return messages.filter((m) => !(m.queued && settled.has(m.eventId)));
}

/**
 * Relay duplicates: one Matrix event can be written up to three times. Keep
 * one queued copy and one read copy (the first of each); settleQueued then
 * shows the read one. Returns true when `next` should be dropped.
 */
export function isRelayDuplicate(
  existing: readonly Settleable[],
  next: Settleable,
): boolean {
  if (next.type !== "relay_inbound" || !next.matrixEventId) return false;
  return existing.some(
    (m) =>
      m.type === "relay_inbound" &&
      m.matrixEventId === next.matrixEventId &&
      (m.queued === true) === (next.queued === true),
  );
}

type Turnable = Settleable & { turnEnd?: true; interrupted?: true };

/**
 * Queued messages to show at the bottom, under the working indicator: still
 * waiting (no pickup yet), while `holding` (the agent is mid-turn), queued
 * during a turn, and with no turn ended since. A message that waited because
 * the agent was asleep was queued after its last turn had ended; one whose
 * turn ended without reading it (pulled back, interrupted) is past waiting.
 * Both stay where they were sent. `messages` is the settled list, oldest
 * first.
 */
export function waitingBehindWorkIds(messages: readonly Turnable[], holding: boolean): Set<string> {
  const ids = new Set<string>();
  if (!holding) return ids;
  let turnEnded = false;
  for (const m of messages) {
    if (m.queued) {
      if (!turnEnded) ids.add(m.eventId);
      continue;
    }
    if (m.type === "message" && m.role === "assistant") {
      turnEnded = m.turnEnd === true || m.interrupted === true;
      if (turnEnded) ids.clear();
    } else if (pairingKey(m) !== null) turnEnded = false;
  }
  return ids;
}
