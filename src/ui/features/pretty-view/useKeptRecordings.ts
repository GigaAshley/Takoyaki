/**
 * useKeptRecordings — the composer's side of kept-recordings.ts: the
 * conversation's recordings that couldn't be transcribed, Try again, Discard,
 * and one try on its own each time the page loads or the conversation
 * reconnects (shape-keep-failed-recordings).
 *
 * Recovered words are handed to `onRecovered` for the compose box — never
 * sent. A failed try leaves the recording listed with the new reason.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { kitConfirm } from "@/components/kit";
import {
  forgetRecording,
  keptRecordingsVersion,
  listKeptRecordings,
  loadKeptRecordings,
  markRecordingFailed,
  subscribeKeptRecordings,
  type KeptRecording,
} from "./kept-recordings";
import { transcribeClip } from "./transcribe-clip";

export interface UseKeptRecordingsArgs {
  conversation: string;
  /** False while the conversation is between connections; true → false → true is a reconnect. */
  connected: boolean;
  /** False until the compose box holds its stored draft — nothing is tried on its own before. */
  ready: boolean;
  /** Words came back: put them in the compose box. `waiting` = the conversation's kept recordings, this one included. */
  onRecovered: (words: string, rec: KeptRecording, waiting: KeptRecording[]) => void;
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
  const { conversation, connected, ready } = args;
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
      const outcome = await transcribeClip(
        rec.audio,
        rec.withHost ? { hostId: rec.hostId, tmuxSession: rec.tmuxSession, durationMs: rec.durationMs } : { durationMs: rec.durationMs },
      );
      // Discarded while it was being tried: its words aren't wanted.
      const waiting = listKeptRecordings(rec.conversation);
      if (!waiting.some((w) => w.id === rec.id)) {
        console.info(`[kept-recording] retry-result-ignored id=${rec.id} why=gone`);
        return;
      }
      if (outcome.kind === "text") {
        const words = outcome.text.trim();
        console.info(`[kept-recording] retry-ok id=${rec.id} how=${how} textLen=${words.length}`);
        if (words) argsRef.current.onRecovered(words, rec, waiting);
        else argsRef.current.onNoWords();
        forgetRecording(rec.id, words ? "recovered" : "unneeded");
      } else {
        console.warn(`[kept-recording] retry-failed id=${rec.id} how=${how} kind=${outcome.kind} reason="${outcome.reason}"`);
        markRecordingFailed(rec.id, outcome.reason, rec.gap);
      }
    } finally {
      inFlight.delete(rec.id);
      if (mountedRef.current) setRetrying(new Set(inFlight));
    }
  }, []);

  /** Each listed recording not yet tried on its own since the last load or reconnect, oldest first. */
  const autoRetry = useCallback(
    async (why: "load" | "reconnect", madeBefore = Infinity) => {
      let tried = autoTried.get(conversation);
      if (!tried) {
        tried = new Set();
        autoTried.set(conversation, tried);
      }
      const due = listKeptRecordings(conversation).filter((r) => r.createdAt < madeBefore && !tried.has(r.id) && !inFlight.has(r.id));
      if (due.length === 0) return;
      console.info(`[kept-recording] auto-retry why=${why} count=${due.length} conversation=${conversation}`);
      for (const rec of due) {
        tried.add(rec.id);
        await runRetry(rec, "auto");
      }
    },
    [conversation, runRetry],
  );

  // Page load (and opening the conversation): once loaded from the device
  // and the box holds its draft. A recording already tried on its own since
  // this page loaded waits for a reconnect or a tap.
  // Once per conversation opened, for what was kept before it was opened: a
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

  const retry = useCallback(
    (id: string) => {
      const rec = listKeptRecordings(conversation).find((r) => r.id === id);
      if (rec) void runRetry(rec, "tap");
    },
    [conversation, runRetry],
  );

  const discard = useCallback(
    async (id: string): Promise<boolean> => {
      const ok = await kitConfirm({
        title: "Discard this recording?",
        body: "What you said will be gone.",
        confirmLabel: "Discard",
        destructive: true,
      });
      if (!ok) return false;
      forgetRecording(id, "discarded");
      return true;
    },
    [],
  );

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
