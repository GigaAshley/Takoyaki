/**
 * relay-history-pager.ts — reads a relay room's message history backwards,
 * one "load older" page at a time, for a single open room pane.
 *
 * Matrix `/messages` pages are timeline events, most of which a pane never
 * shows (joins, renames, power levels — every room starts with a run of
 * them), and its `from` cursor is an opaque token handed back with the
 * previous page, never an event id. So the pager:
 *
 *   - keeps the token between requests (one pager per WS connection);
 *   - reads pages until it holds one message more than asked for, keeping
 *     the extras for the next request — the extra one is how it knows,
 *     without lying, that something older is still there;
 *   - treats a page with no `end`, or an empty chunk, as the room's start.
 *     Synapse returns `end` on the last non-empty page and drops it on the
 *     empty page after. The spec allows an empty chunk with `end` mid-room
 *     (e.g. events the reader can't see); this pager reads as the server
 *     admin, which sees everything, so an empty chunk is taken as the end;
 *   - stops after `maxPages` reads per request so a room with a huge run of
 *     non-message events can't stall a click — then it reports more only if
 *     the token is still live.
 *
 * The first page's `start` token is the room's "now" position; the live
 * tick follows new events forward from it (`liveToken`).
 */

export type HistoryPage =
  | {
      ok: true;
      /** Messages only, in the order Matrix returned them (newest first). */
      events: unknown[];
      /** Timeline events in the chunk before non-messages were dropped. */
      rawCount: number;
      start?: string;
      end?: string;
    }
  | { ok: false; status: number; error: string };

export type FetchHistoryPage = (
  roomId: string,
  from: string | undefined,
  limit: number,
) => Promise<HistoryPage>;

export type ReadOlderResult =
  | { ok: true; events: unknown[]; hasMore: boolean }
  | { ok: false; status: number; error: string };

/** Matrix events per `/messages` read. */
export const HISTORY_PAGE_LIMIT = 50;
/** Most `/messages` reads one request may make. */
export const HISTORY_MAX_PAGES_PER_READ = 10;

export class RelayHistoryPager {
  private token: string | undefined = undefined;
  private buffer: unknown[] = [];
  private exhausted = false;
  private started = false;
  private running: Promise<unknown> = Promise.resolve();
  /** Forward cursor for the live tick; set by the first page read. */
  liveToken: string | null = null;

  constructor(
    private readonly roomId: string,
    private readonly fetchPage: FetchHistoryPage,
    private readonly opts: { pageLimit?: number; maxPages?: number } = {},
  ) {}

  /**
   * The next `count` older messages, newest first. Calls run one after
   * another so two quick requests never read the same page twice.
   */
  readOlder(count: number): Promise<ReadOlderResult> {
    const run = this.running.then(() => this.readOlderNow(count));
    this.running = run.catch(() => undefined);
    return run;
  }

  private async readOlderNow(count: number): Promise<ReadOlderResult> {
    const pageLimit = this.opts.pageLimit ?? HISTORY_PAGE_LIMIT;
    const maxPages = this.opts.maxPages ?? HISTORY_MAX_PAGES_PER_READ;
    let pages = 0;
    while (this.buffer.length <= count && !this.exhausted && pages < maxPages) {
      const from = this.started ? this.token : undefined;
      const page = await this.fetchPage(this.roomId, from, pageLimit);
      if (page.ok === false) return page;
      pages += 1;
      if (!this.started) {
        this.started = true;
        this.liveToken = page.start ?? null;
      }
      this.buffer.push(...page.events);
      if (page.end === undefined || page.rawCount === 0) {
        this.exhausted = true;
      } else {
        this.token = page.end;
      }
    }
    const events = this.buffer.splice(0, count);
    return {
      ok: true,
      events,
      hasMore: this.buffer.length > 0 || !this.exhausted,
    };
  }
}
