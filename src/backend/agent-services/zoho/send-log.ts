/**
 * zoho/send-log.ts — each person's cap on things agents do for them in a
 * window of time (mail and chat posts an hour, CRM requests a day), kept in
 * memory.
 */

const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/** Sends per person in the last window (an hour unless given), in memory. */
export class SendLog {
  private readonly times = new Map<string, number[]>();
  constructor(private readonly windowMs: number = HOUR_MS) {}
  /** Take a place under the cap; false when it's full. */
  reserve(userId: string, cap: number, now: number): boolean {
    const recent = (this.times.get(userId) ?? []).filter((t) => t > now - this.windowMs);
    if (recent.length >= cap) {
      this.times.set(userId, recent);
      return false;
    }
    recent.push(now);
    this.times.set(userId, recent);
    return true;
  }
  /** Give back a place whose send didn't happen. */
  release(userId: string, at: number): void {
    const list = this.times.get(userId);
    const i = list?.lastIndexOf(at) ?? -1;
    if (list && i >= 0) list.splice(i, 1);
  }
  /** How many places are taken in the window now. */
  used(userId: string, now: number): number {
    return (this.times.get(userId) ?? []).filter((t) => t > now - this.windowMs).length;
  }
  /** When the oldest send in the window drops out of it. */
  nextFree(userId: string, now: number): number | null {
    const recent = (this.times.get(userId) ?? []).filter((t) => t > now - this.windowMs);
    return recent.length > 0 ? Math.min(...recent) + this.windowMs : null;
  }
}
