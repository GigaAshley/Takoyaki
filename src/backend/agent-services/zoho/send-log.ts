/**
 * zoho/send-log.ts — each person's hourly cap on things agents send for them
 * (mail, chat posts), kept in memory.
 */

const HOUR_MS = 60 * 60 * 1000;

/** Sends per person in the last hour, in memory. */
export class SendLog {
  private readonly times = new Map<string, number[]>();
  /** Take a place under the cap; false when it's full. */
  reserve(userId: string, cap: number, now: number): boolean {
    const recent = (this.times.get(userId) ?? []).filter((t) => t > now - HOUR_MS);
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
  /** When the oldest send in the window drops out of it. */
  nextFree(userId: string, now: number): number | null {
    const recent = (this.times.get(userId) ?? []).filter((t) => t > now - HOUR_MS);
    return recent.length > 0 ? Math.min(...recent) + HOUR_MS : null;
  }
}
