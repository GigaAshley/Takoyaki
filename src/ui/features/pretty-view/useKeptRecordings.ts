/**
 * useKeptRecordings — the composer's side of kept-recordings.ts: the
 * conversation's recordings that couldn't be transcribed, Try again, Discard,
 * and one try on its own each time the page loads or the conversation
 * reconnects (shape-keep-failed-recordings).
 *
 * Recovered words are handed to `onRecovered` for the compose box — never
 * sent. A failed try leaves the recording listed with the new reason. Words
 * that come back after the composer has moved to another conversation (or
 * closed) aren't placed anywhere: the recording stays kept for later.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { kitConfirm } from "@/components/kit";
import {
  forgetRecording,
  isStillKept,
  keptRecordingsVersion,
  listKeptRecordings,
  loadKeptRecordings,
  markRecordingFailed,
  refreshLivePages,
  subscribeKeptRecordings,
  type KeptRecording,
} from "./kept-recordings";
import { transcribeClip } from "./transcribe-clip";

/** A retry gives up after the server's own limit, plus slack. */
export const KEPT_RETRY_TIMEOUT_MS = 3.5 * 60 * 1000;

export interface UseKeptRecordingsArgs {
  conversation: string;
  /** False while the conversation is between connections; true → false → true is a reconnect. */
  connected: boolean;
  /** False until the compose box holds this conversation's stored draft — nothing is tried on its own before. */
  ready: boolean;
  /** True while tries on their own must wait (a dictation's words are on their way into a send). */
  hold: boolean;
  /** Words came back: put them in the compose box. */
  onRecovered: (words: string, rec: KeptRecording) => void;
  /** It was transcribed, but no words came out of it. */
  onNoWords: () => void;
}

export interface UseKeptRecordingsReturn {
  recordings: KeptRecording[];
  /** Ids being tried again right now. */
  retrying: ReadonlySet<string>;
  retry: (id: string) => void;
  /** Asks first; resolves true when it was thrown away. */
  discard: (id: string) => Promise<boolean>;
}

/** In flight anywhere on this page — a manual and an automatic try never overlap. */
const inFlight = new Set<string>();
/** Tried on its own since this page loaded or the conversation last reconnected. */
const autoTried = new Map<string, Set<string>>();

/** Tests only. */
export function __resetKeptRecordingRetriesForTests(): void {
  inFlight.clear();
  autoTried.clear();
}

export function useKeptRecordings(args: UseKeptRecordingsArgs): UseKeptRecordingsReturn {
  const { conversation, connected, ready, hold } = args;
  const argsRef = useRef(args);
  argsRef.current = args;

  const version = useSyncExternalStore(subscribeKeptRecordings, keptRecordingsVersion, keptRecordingsVersion);
  // Re-listed on every store change (version) and conversation switch.
  const recordings = useListed(conversation, version);

  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const wasConnectedRef = useRef(connected);
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const holdRef = useRef(hold);
  holdRef.current = hold;

  const [retrying, setRetrying] = useState<ReadonlySet<string>>(() => new Set());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runRetry = useCallback(async (rec: KeptRecording, how: "tap" | "auto"): Promise<void> => {
    if (inFlight.has(rec.id)) return;
    inFlight.add(rec.id);
    if (mountedRef.current) setRetrying(new Set(inFlight));
    console.info(`[kept-recording] retry-start id=${rec.id} source=${rec.source} how=${how} conversation=${rec.conversation}`);
    try {
      // Another tab may have recovered or discarded it.
      if (!(await isStillKept(rec.id))) return;
      const outcome = await transcribeClip(rec.audio, {
        ...(rec.withHost ? { hostId: rec.hostId, tmuxSession: rec.tmuxSession } : {}),
        durationMs: rec.durationMs,
        timeoutMs: KEPT_RETRY_TIMEOUT_MS,
      });
      // Discarded (here or in another tab) while it was being tried: its words aren't wanted.
      if (!(await isStillKept(rec.id))) {
        console.info(`[kept-recording] retry-result-ignored id=${rec.id} why=gone`);
        return;
      }
      if (outcome.kind !== "text") {
        console.warn(`[kept-recording] retry-failed id=${rec.id} how=${how} kind=${outcome.kind} reason="${outcome.reason}"`);
        markRecordingFailed(rec.id, outcome.reason, rec.gap);
        return;
      }
      const words = outcome.text.trim();
      // The composer moved on (another conversation, or closed): keep it for
      // when its own conversation is open again.
      if (!mountedRef.current || argsRef.current.conversation !== rec.conversation) {
        console.info(`[kept-recording] retry-result-held id=${rec.id} why=${mountedRef.current ? "conversation-changed" : "closed"}`);
        return;
      }
      console.info(`[kept-recording] retry-ok id=${rec.id} how=${how} textLen=${words.length}`);
      if (words) argsRef.current.onRecovered(words, rec);
      else argsRef.current.onNoWords();
      forgetRecording(rec.id, words ? "recovered" : "unneeded");
    } finally {
      inFlight.delete(rec.id);
      if (mountedRef.current) setRetrying(new Set(inFlight));
    }
  }, []);

  /** A try on its own waiting for `hold` to end. */
  const deferredRef = useRef<{ why: "load" | "reconnect"; madeBefore: number } | null>(null);

  /** Each listed recording not yet tried on its own since the last load or reconnect, oldest first. */
  const autoRetry = useCallback(
    async (why: "load" | "reconnect", madeBefore = Infinity) => {
      if (holdRef.current) {
        deferredRef.current = { why, madeBefore: Math.max(madeBefore, deferredRef.current?.madeBefore ?? -Infinity) };
        console.info(`[kept-recording] auto-retry-held why=${why} conversation=${conversation}`);
        return;
      }
      await refreshLivePages();
      let tried = autoTried.get(conversation);
      if (!tried) {
        tried = new Set();
        autoTried.set(conversation, tried);
      }
      const due = listKeptRecordings(conversation).filter((r) => r.createdAt < madeBefore && !tried.has(r.id) && !inFlight.has(r.id));
      if (due.length === 0) return;
      console.info(`[kept-recording] auto-retry why=${why} count=${due.length} conversation=${conversation}`);
      for (const rec of due) {
        if (holdRef.current || argsRef.current.conversation !== conversation) return;
        tried.add(rec.id);
        await runRetry(rec, "auto");
      }
    },
    [conversation, runRetry],
  );

  // Page load (and opening the conversation): once loaded from the device
  // and the box holds its draft, for what was kept before it was opened. A
  // recording that fails after that waits for a reconnect or a tap.
  const openedRef = useRef<{ conversation: string; at: number; tried: boolean } | null>(null);
  if (openedRef.current?.conversation !== conversation) openedRef.current = { conversation, at: Date.now(), tried: false };
  useEffect(() => {
    const opened = openedRef.current;
    if (!ready || !opened || opened.tried) return;
    opened.tried = true;
    void loadKeptRecordings().then(() => {
      if (connectedRef.current) void autoRetry("load", opened.at);
    });
  }, [autoRetry, ready, conversation]);

  // Reconnect: everything gets one more try on its own.
  useEffect(() => {
    const was = wasConnectedRef.current;
    wasConnectedRef.current = connected;
    if (!connected || was || !readyRef.current) return;
    autoTried.delete(conversation);
    void loadKeptRecordings().then(() => autoRetry("reconnect"));
  }, [connected, conversation, autoRetry]);

  // A held try goes once the hold ends.
  useEffect(() => {
    if (hold || !deferredRef.current) return;
    const { why, madeBefore } = deferredRef.current;
    deferredRef.current = null;
    void autoRetry(why, madeBefore);
  }, [hold, autoRetry]);

  const retry = useCallback(
    (id: string) => {
      const rec = listKeptRecordings(conversation).find((r) => r.id === id);
      if (rec) void runRetry(rec, "tap");
    },
    [conversation, runRetry],
  );

  const discard = useCallback(async (id: string): Promise<boolean> => {
    const ok = await kitConfirm({
      title: "Discard this recording?",
      body: "What you said will be gone.",
      confirmLabel: "Discard",
      destructive: true,
    });
    if (!ok) return false;
    forgetRecording(id, "discarded");
    return true;
  }, []);

  return { recordings, retrying, retry, discard };
}

function useListed(conversation: string, version: number): KeptRecording[] {
  const cache = useRef<{ conversation: string; version: number; list: KeptRecording[] } | null>(null);
  const c = cache.current;
  if (c && c.conversation === conversation && c.version === version) return c.list;
  const list = listKeptRecordings(conversation);
  cache.current = { conversation, version, list };
  return list;
}
