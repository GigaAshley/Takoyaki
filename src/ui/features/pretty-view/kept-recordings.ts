/**
 * kept-recordings — recordings that couldn't be turned into text yet, kept on
 * this device so what the user said isn't lost (shape-keep-failed-recordings).
 *
 * A dictation, or one piece of a voice-mode turn, is kept the moment the user
 * stops talking and forgotten as soon as its words come back. If the
 * transcription fails (or the page goes away first) it stays here, tied to the
 * conversation it was said in, until it is transcribed, discarded, or
 * KEEP_FOR_MS passes. The composer lists the failed ones with Try again and
 * Discard (useKeptRecordings).
 *
 * Held in memory always, and in IndexedDB when the browser allows it so a
 * reload or a deploy's reload doesn't lose them. A browser that won't store
 * them (private browsing, storage refused) just keeps them for as long as the
 * page is open — no warning, no special handling.
 *
 * Log lines use the `[kept-recording]` prefix.
 */

import { getCurrentUser } from "@/state/user-scoped-cache";

/** How long a recording nobody retried or discarded is kept. */
export const KEEP_FOR_MS = 14 * 24 * 60 * 60 * 1000;

/** Why a recording from an earlier page was never transcribed. */
export const RELOADED_REASON = "The page reloaded before it was transcribed";

const DB_NAME = "kept-recordings";
const DB_VERSION = 1;
const STORE = "recordings";

/** Where a voice-mode piece's words belong in the compose box. */
export interface KeptGap {
  /**
   * Which gap marker in the compose box is this piece's (0-based, counting
   * every marker in the box). Moves down by one each time an earlier marker
   * is filled by its own recovered words.
   */
  markerIndex: number;
}

export interface KeptRecording {
  id: string;
  /** The signed-in user who said it. */
  owner: string;
  /** The conversation it was said in (see keptConversationKey). */
  conversation: string;
  source: "dictation" | "voice-mode";
  audio: Blob;
  createdAt: number;
  durationMs: number | null;
  /** Transcribe with the host, so the server's "slash …" rewrite applies. */
  withHost: boolean;
  hostId: number | null;
  tmuxSession: string | null;
  /** Why it couldn't be transcribed; null while its first try is under way. */
  failure: string | null;
  /** The page that made it — a first try from another page never finished. */
  page: string;
  gap?: KeptGap;
}

export interface KeepInput {
  conversation: string;
  source: KeptRecording["source"];
  audio: Blob;
  durationMs: number | null;
  withHost: boolean;
  hostId: number | null;
  tmuxSession: string | null;
}

/** The conversation a composer belongs to: a relay room, or a host's session. */
export function keptConversationKey(hostId: number, tmuxSession: string | null | undefined, roomId?: string | null): string {
  return roomId ? `room:${roomId}` : `host:${hostId}:${tmuxSession ?? ""}`;
}

function randomId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

/** This page load. */
let PAGE_ID = randomId();

// Each page holds a lock named after it for as long as it is open, so
// another tab's recording still being transcribed isn't mistaken for one a
// closed page left behind. Without Web Locks every other page counts as gone.
const PAGE_LOCK_PREFIX = "kept-recordings-page:";
function holdPageLock(): void {
  try {
    void navigator.locks?.request(`${PAGE_LOCK_PREFIX}${PAGE_ID}`, () => new Promise<void>(() => {}));
  } catch {
    // No Web Locks: nothing to hold.
  }
}
if (typeof navigator !== "undefined") holdPageLock();

/** Other pages open right now (refreshed on load and before automatic retries). */
let livePages = new Set<string>();

export async function refreshLivePages(): Promise<void> {
  try {
    const state = await navigator.locks?.query();
    const next = new Set<string>();
    for (const lock of state?.held ?? []) {
      if (lock.name?.startsWith(PAGE_LOCK_PREFIX)) next.add(lock.name.slice(PAGE_LOCK_PREFIX.length));
    }
    next.delete(PAGE_ID);
    const before = [...livePages].sort().join(",");
    livePages = next;
    if ([...next].sort().join(",") !== before) changed();
  } catch {
    livePages = new Set();
  }
}

const memory = new Map<string, KeptRecording>();
const listeners = new Set<() => void>();
let version = 0;

function changed(): void {
  version += 1;
  for (const l of [...listeners]) l();
}

export function subscribeKeptRecordings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Bumped on every change — a snapshot key for useSyncExternalStore. */
export function keptRecordingsVersion(): number {
  return version;
}

// ---- Device storage (IndexedDB, best effort) ---------------------------------

/** Where kept recordings outlive the page. Every call settles; failures resolve null. */
export interface KeptRecordingsBackend {
  getAll: () => Promise<KeptRecording[] | null>;
  /** undefined: not stored (gone); null: storage unavailable. */
  get: (id: string) => Promise<KeptRecording | undefined | null>;
  put: (rec: KeptRecording) => Promise<unknown>;
  delete: (id: string) => Promise<unknown>;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") {
        resolve(null);
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        console.warn(`[kept-recording] db-open-failed errMessage="${req.error?.message ?? "unknown"}"`);
        resolve(null);
      };
      req.onblocked = () => {
        // Another tab is upgrading: memory only for now, try again next time.
        console.warn(`[kept-recording] db-open-blocked`);
        dbPromise = null;
        resolve(null);
      };
    } catch (err) {
      console.warn(`[kept-recording] db-open-threw errMessage="${err instanceof Error ? err.message : String(err)}"`);
      resolve(null);
    }
  });
  return dbPromise;
}

function inStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) {
          resolve(null);
          return;
        }
        try {
          const req = run(db.transaction(STORE, mode).objectStore(STORE));
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => {
            console.warn(`[kept-recording] db-${mode}-failed errMessage="${req.error?.message ?? "unknown"}"`);
            resolve(null);
          };
        } catch (err) {
          console.warn(`[kept-recording] db-${mode}-threw errMessage="${err instanceof Error ? err.message : String(err)}"`);
          resolve(null);
        }
      }),
  );
}

const indexedDbBackend: KeptRecordingsBackend = {
  getAll: () => inStore("readonly", (s) => s.getAll() as IDBRequest<KeptRecording[]>),
  get: (id) =>
    openDb().then((db) =>
      db ? inStore("readonly", (s) => s.get(id) as IDBRequest<KeptRecording | undefined>).then((r) => (r === null ? undefined : r)) : null,
    ),
  put: (rec) => inStore("readwrite", (s) => s.put(rec)),
  delete: (id) => inStore("readwrite", (s) => s.delete(id)),
};

let backend: KeptRecordingsBackend = indexedDbBackend;

function persist(rec: KeptRecording): void {
  void backend.put(rec);
}

function unpersist(id: string): void {
  void backend.delete(id);
}

let loadPromise: Promise<void> | null = null;

/** Bring in what earlier pages kept (once per page); drops expired ones. */
export function loadKeptRecordings(): Promise<void> {
  if (loadPromise) return loadPromise;
  loadPromise = refreshLivePages().then(() => backend.getAll()).then((all) => {
    if (!all) return;
    const now = Date.now();
    let added = 0;
    for (const rec of all) {
      if (!rec || typeof rec.id !== "string" || !(rec.audio instanceof Blob)) continue;
      if (now - rec.createdAt > KEEP_FOR_MS) {
        console.info(`[kept-recording] expired id=${rec.id} source=${rec.source} ageMs=${now - rec.createdAt}`);
        unpersist(rec.id);
        continue;
      }
      if (memory.has(rec.id)) continue;
      memory.set(rec.id, rec);
      added += 1;
    }
    console.info(`[kept-recording] loaded count=${added}`);
    if (added > 0) changed();
  });
  return loadPromise;
}

// ---- The store ---------------------------------------------------------------

/** Keep a recording whose first transcription is about to start. Returns its id. */
export function keepRecording(input: KeepInput): string {
  const rec: KeptRecording = {
    ...input,
    id: randomId(),
    owner: getCurrentUser() ?? "__anon",
    createdAt: Date.now(),
    failure: null,
    page: PAGE_ID,
  };
  memory.set(rec.id, rec);
  persist(rec);
  console.info(`[kept-recording] saved id=${rec.id} source=${rec.source} conversation=${rec.conversation} bytes=${rec.audio.size}`);
  // Not listed until it fails: no change notice needed.
  return rec.id;
}

/** It couldn't be transcribed: list it, with why. */
export function markRecordingFailed(id: string, failure: string, gap?: KeptGap): void {
  const rec = memory.get(id);
  if (!rec) return;
  const next: KeptRecording = { ...rec, failure, ...(gap ? { gap } : {}) };
  memory.set(id, next);
  persist(next);
  console.warn(`[kept-recording] failed id=${id} source=${rec.source} reason="${failure}"${gap ? ` gapMarker=${gap.markerIndex}` : ""}`);
  changed();
}

/** Its words came back, it was discarded, or it was never wanted. */
export function forgetRecording(id: string, why: "recovered" | "discarded" | "unneeded"): void {
  const rec = memory.get(id);
  if (!rec) return;
  memory.delete(id);
  unpersist(id);
  console.info(`[kept-recording] forgotten id=${id} source=${rec.source} why=${why}`);
  if (listed(rec)) changed();
}

/**
 * Still kept on the device? Another tab may have recovered or discarded it.
 * One that's gone is dropped here too. True when the device stores nothing
 * (memory is all there is).
 */
export async function isStillKept(id: string): Promise<boolean> {
  if (!memory.has(id)) return false;
  const stored = await backend.get(id);
  if (stored !== undefined) return memory.has(id);
  const rec = memory.get(id);
  memory.delete(id);
  console.info(`[kept-recording] gone-elsewhere id=${id} source=${rec?.source ?? "unknown"}`);
  if (rec && listed(rec)) changed();
  return false;
}

/** A gap marker at `markerIndex` in `conversation` was filled: later gaps move down by one. */
export function gapFilled(conversation: string, markerIndex: number): void {
  for (const rec of memory.values()) {
    if (rec.conversation !== conversation || !rec.gap || rec.gap.markerIndex <= markerIndex) continue;
    const next: KeptRecording = { ...rec, gap: { markerIndex: rec.gap.markerIndex - 1 } };
    memory.set(rec.id, next);
    persist(next);
  }
}

/** Needs the user: failed, or left unfinished by a page that's gone. */
function listed(rec: KeptRecording): boolean {
  return rec.failure !== null || (rec.page !== PAGE_ID && !livePages.has(rec.page));
}

/**
 * The signed-in user's recordings in `conversation` that need them, oldest
 * first: failed ones, and ones an earlier page never finished.
 */
export function listKeptRecordings(conversation: string): KeptRecording[] {
  const owner = getCurrentUser() ?? "__anon";
  const now = Date.now();
  const out: KeptRecording[] = [];
  for (const rec of memory.values()) {
    if (rec.owner !== owner || rec.conversation !== conversation || !listed(rec)) continue;
    if (now - rec.createdAt > KEEP_FOR_MS) continue;
    out.push(rec.failure === null ? { ...rec, failure: RELOADED_REASON } : rec);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Where recovered words go in `body`: the piece's own gap marker, when it is
 * still there; otherwise the end, after a space. `filled` says which.
 */
export function placeRecoveredWords(
  body: string,
  words: string,
  gap: KeptGap | undefined,
  marker: string,
): { text: string; filled: boolean } {
  if (gap) {
    let at = -1;
    for (let i = 0; i <= gap.markerIndex; i += 1) {
      at = body.indexOf(marker, at + 1);
      if (at < 0) break;
    }
    if (at >= 0) return { text: body.slice(0, at) + words + body.slice(at + marker.length), filled: true };
  }
  if (!body) return { text: words, filled: false };
  return { text: /\s$/.test(body) ? body + words : `${body} ${words}`, filled: false };
}

/** How many gap markers `body` holds. */
export function countMarkers(body: string, marker: string): number {
  let n = 0;
  for (let at = body.indexOf(marker); at >= 0; at = body.indexOf(marker, at + marker.length)) n += 1;
  return n;
}

/** Tests only: forget everything in memory (a fresh page's view) and use `next` as the device's storage. */
export function __resetKeptRecordingsForTests(next: KeptRecordingsBackend | null = null): void {
  memory.clear();
  listeners.clear();
  loadPromise = null;
  dbPromise = null;
  version = 0;
  backend = next ?? indexedDbBackend;
  PAGE_ID = randomId();
  livePages = new Set();
}
