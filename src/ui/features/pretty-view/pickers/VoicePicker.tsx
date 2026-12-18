import { useEffect, useRef, useState } from "react";
import axios from "axios";
import { Play, Square, Loader2 } from "lucide-react";
import { postSpeak, SAMPLE_PHRASE, type VoiceOption } from "@/api/voice-api";
import { useVoiceCatalog, voiceLabel } from "./useVoiceCatalog";
import { notifySpeakFailed } from "../speak-errors";
import { pauseButtonSpeech } from "../speak-singleton";
import { KitButton, KitSpinner } from "@/components/kit";
import { cn } from "@/lib/utils";

export { SAMPLE_PHRASE };

// The voice list comes from the server (the active TTS provider's voices) —
// the app keeps no list of its own. A saved voice the active provider doesn't
// offer is still shown, greyed out with a note, never replaced or blanked:
// saved voices survive provider switches untouched.
export const UNAVAILABLE_NOTE = "Not available on the current voice service";
export const LIST_ERROR_NOTE = "Couldn't load the voice list";

/** The "no voice of its own" choice; saved as the empty string. */
const DEFAULT_ID = "";

interface Row {
  id: string;
  name: string;
  description?: string;
}

/**
 * A list of voices to audition straight through: every row has its own play
 * button and a Use button. Playing never changes the saved voice; Use calls
 * onChange. The current voice is pinned above the scrolling list.
 *
 * A row's play button turns hollow once played. That memory lives in this
 * component, so closing whatever holds it (a panel, the Preferences page)
 * forgets it — and stops any sample still playing.
 */
export function VoicePicker({
  value,
  onChange,
  disabled,
  ariaLabel,
  defaultLabel = "Default",
  defaultDescription,
  defaultVoices = [],
  unavailableNote = UNAVAILABLE_NOTE,
  listClassName,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
  /** Name of the "no voice of its own" row ("Role's voice", "Default"…). */
  defaultLabel?: string;
  defaultDescription?: string;
  /** Voice candidates the default row's sample plays (what it resolves to). */
  defaultVoices?: readonly string[];
  /** Shown in place of the description when the saved voice isn't offered. */
  unavailableNote?: string;
  /** Height cap of the scrolling part (the current row stays above it). */
  listClassName?: string;
}) {
  const catalogState = useVoiceCatalog();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  // Bumped on every play/stop: a sample that arrives after it was superseded
  // is dropped instead of talking over the newer one.
  const seqRef = useRef(0);
  // The sample request in flight, so stopping cancels it rather than letting
  // the provider synthesize audio nobody will hear.
  const abortRef = useRef<AbortController | null>(null);
  // After Use, the chosen voice's row is rebuilt at the top; focus follows it
  // so keyboard users aren't dropped at the top of the page.
  const currentPlayRef = useRef<HTMLButtonElement | null>(null);
  const currentRowRef = useRef<HTMLLIElement | null>(null);
  const focusCurrentRef = useRef(false);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [played, setPlayed] = useState<ReadonlySet<string>>(() => new Set());

  function releaseAudio(): void {
    if (audioRef.current) {
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current++;
      abortRef.current?.abort();
      releaseAudio();
    };
  }, []);

  useEffect(() => {
    if (!focusCurrentRef.current) return;
    // A host that disables the list while it saves: a disabled button can't
    // take focus, so wait until the save is through.
    if (disabled) return;
    focusCurrentRef.current = false;
    (currentPlayRef.current ?? currentRowRef.current)?.focus();
  }, [value, disabled]);

  function stop(): void {
    seqRef.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    releaseAudio();
    setLoadingId(null);
    setPlayingId(null);
  }

  async function play(rowId: string): Promise<void> {
    // The same row again stops it (whether still fetching or playing).
    if (loadingId === rowId || playingId === rowId) {
      console.info(`[voice-picker] sample-stop voice="${rowId}"`);
      stop();
      return;
    }
    stop();
    // One voice at a time: a message being read aloud pauses for the sample.
    pauseButtonSpeech();
    const seq = seqRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setLoadingId(rowId);
    const voices = rowId === DEFAULT_ID ? defaultVoices : [rowId];
    console.info(`[voice-picker] sample-start voice="${rowId}" candidates=[${voices.join(",")}]`);
    let blob: Blob;
    try {
      blob = await postSpeak(SAMPLE_PHRASE, voices, controller.signal);
    } catch (err) {
      // Stopped, superseded or closed: nothing to report.
      if (seq !== seqRef.current || !mountedRef.current || axios.isCancel(err)) return;
      setLoadingId(null);
      // handleApiError already logged; never fail silently (provider down,
      // key revoked, out of credits).
      const status = (err as { status?: unknown })?.status;
      notifySpeakFailed(typeof status === "number" ? status : 502, err);
      return;
    }
    if (seq !== seqRef.current || !mountedRef.current) return;
    abortRef.current = null;
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    audioRef.current = audio;
    urlRef.current = url;
    const finished = () => {
      if (audioRef.current !== audio) return;
      releaseAudio();
      if (mountedRef.current) setPlayingId(null);
    };
    audio.onended = finished;
    audio.onerror = () => {
      console.warn(`[voice-picker] sample-audio-error voice="${rowId}" code=${audio.error?.code ?? "none"}`);
      finished();
    };
    setLoadingId(null);
    setPlayingId(rowId);
    // patch #211 lesson: NEVER bare audio.play().catch(...)
    Promise.resolve(audio.play()).then(() => {
      // Played means heard: only once playback has actually started.
      if (mountedRef.current) setPlayed((prev) => (prev.has(rowId) ? prev : new Set(prev).add(rowId)));
    }).catch((err: unknown) => {
      console.warn(
        `[voice-picker] sample-play-failed voice="${rowId}" errMessage="${err instanceof Error ? err.message : String(err)}"`,
      );
      if (audioRef.current === audio && mountedRef.current) {
        releaseAudio();
        setPlayingId(null);
      }
    });
  }

  function use(rowId: string): void {
    console.info(`[voice-picker] use voice="${rowId}" previous="${value}"`);
    stop();
    focusCurrentRef.current = true;
    onChange(rowId);
  }

  const ready = catalogState.status === "ready";
  const listFailed = catalogState.status === "error";
  const voices: VoiceOption[] = ready ? catalogState.catalog.voices : [];
  const defaultRow: Row = { id: DEFAULT_ID, name: defaultLabel, description: defaultDescription };
  // The saved value isn't in the active provider's list → keep it on screen,
  // greyed out, rather than pretending the default was chosen.
  const valueUnavailable = ready && value !== DEFAULT_ID && !voices.some((v) => v.id === value);
  const current: Row =
    value === DEFAULT_ID
      ? defaultRow
      : (voices.find((v) => v.id === value) ?? { id: value, name: voiceLabel(catalogState, value) });
  const others: Row[] = ready ? [defaultRow, ...voices].filter((r) => r.id !== value) : [];

  function renderRow(row: Row, isCurrent: boolean) {
    const unavailable = isCurrent && valueUnavailable;
    const isPlaying = playingId === row.id;
    const isLoading = loadingId === row.id;
    const wasPlayed = played.has(row.id);
    const description = unavailable ? unavailableNote : row.description;
    return (
      <li
        key={isCurrent ? `current:${row.id}` : row.id}
        ref={isCurrent ? currentRowRef : undefined}
        tabIndex={isCurrent ? -1 : undefined}
        className={cn(
          "group flex items-center gap-2.5 min-h-[46px] px-2 py-1.5 rounded-[9px] focus:outline-none",
          isCurrent ? "bg-[var(--k-acc-soft)]" : "hover:bg-white/[0.04] focus-within:bg-white/[0.04]",
        )}
        data-testid={isCurrent ? "voice-picker-current" : "voice-picker-row"}
        data-voice={row.id}
        data-unavailable={unavailable ? "true" : undefined}
      >
        {unavailable || (isCurrent && !ready && row.id !== DEFAULT_ID) ? (
          // Nothing to play: the current voice service can't speak it (or,
          // until the list says, may not — the server would quietly play its
          // default instead).
          <span className="w-[30px] h-[30px] shrink-0" aria-hidden="true" />
        ) : (
          <button
            ref={isCurrent ? currentPlayRef : undefined}
            type="button"
            aria-label={isPlaying || isLoading ? `Stop ${row.name}` : `Play ${row.name}${wasPlayed ? " again" : ""}`}
            title={isPlaying || isLoading ? "Stop" : "Play sample"}
            onClick={() => void play(row.id)}
            disabled={disabled}
            aria-busy={isLoading || undefined}
            data-testid="voice-picker-play"
            data-played={wasPlayed ? "true" : undefined}
            className={cn(
              "w-[30px] h-[30px] shrink-0 rounded-full grid place-items-center cursor-pointer transition-colors",
              "focus-visible:outline-2 focus-visible:outline-[var(--k-acc)] focus-visible:outline-offset-1",
              "disabled:opacity-40 disabled:pointer-events-none [&_svg]:w-3.5 [&_svg]:h-3.5",
              isPlaying
                ? "bg-[var(--k-voice-speak)] text-[#0d2a1b]"
                : wasPlayed
                  ? "bg-transparent text-[var(--k-t3)] shadow-[inset_0_0_0_1.5px_var(--k-t3)] hover:bg-[var(--k-s3)] hover:text-[var(--k-t1)]"
                  : "bg-[var(--k-t1)] text-[var(--k-bg)] hover:bg-white",
            )}
          >
            {isLoading ? (
              <Loader2 className="animate-spin" data-testid="voice-picker-play-spinner" />
            ) : isPlaying ? (
              <Square fill="currentColor" />
            ) : (
              <Play fill="currentColor" />
            )}
          </button>
        )}
        <div className={cn("flex-1 min-w-0", unavailable && "opacity-50")}>
          <div className="flex items-center gap-1.5 text-sm font-semibold min-w-0">
            <span className="truncate">{row.name}</span>
            {isCurrent && <span className="shrink-0 text-[11px] font-semibold text-[var(--k-acc-text)]">Current</span>}
          </div>
          {description && (
            <div
              className="text-xs text-[var(--k-t2)] truncate"
              title={description}
              data-testid={unavailable ? "voice-picker-unavailable-note" : undefined}
            >
              {description}
            </div>
          )}
        </div>
        {!isCurrent && (
          <KitButton
            size="sm"
            aria-label={`Use ${row.name}`}
            onClick={() => use(row.id)}
            disabled={disabled}
            data-testid="voice-picker-use"
            className={cn(
              "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
              "[@media(any-pointer:coarse)]:opacity-100",
            )}
          >
            Use
          </KitButton>
        )}
      </li>
    );
  }

  return (
    <div className="flex flex-col min-w-0" data-testid="voice-picker">
      <ul role="list" aria-label="Current voice" className="flex flex-col">
        {renderRow(current, true)}
      </ul>
      <div className="h-px bg-[var(--k-hair)] mx-2 my-1" aria-hidden="true" />
      {ready ? (
        <ul
          role="list"
          aria-label={ariaLabel}
          className={cn("flex flex-col gap-0.5 overflow-y-auto overscroll-contain", listClassName ?? "max-h-[min(340px,45vh)]")}
          data-testid="voice-picker-list"
        >
          {others.map((row) => renderRow(row, false))}
        </ul>
      ) : listFailed ? (
        <span data-testid="voice-picker-list-error" className="k-err px-2 py-1.5">
          {LIST_ERROR_NOTE}
        </span>
      ) : (
        <span className="flex items-center gap-2 px-2 py-1.5 k-help" data-testid="voice-picker-loading">
          <KitSpinner /> Loading voices…
        </span>
      )}
    </div>
  );
}
