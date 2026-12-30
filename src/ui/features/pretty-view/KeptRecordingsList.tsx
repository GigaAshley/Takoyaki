/**
 * KeptRecordingsList — under the composer, one line per recording that
 * couldn't be transcribed: when it was said, how long it is, why it failed,
 * Try again and Discard (shape-keep-failed-recordings).
 */

import { KitButton } from "@/components/kit";
import type { KeptRecording } from "./kept-recordings";

export interface KeptRecordingsListProps {
  recordings: KeptRecording[];
  retrying: ReadonlySet<string>;
  onRetry: (id: string) => void;
  onDiscard: (id: string) => void;
}

function keptRecordingWhen(createdAt: number, now = Date.now()): string {
  const d = new Date(createdAt);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const sameDay = new Date(now).toDateString() === d.toDateString();
  return sameDay ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

function keptRecordingLength(durationMs: number | null): string | null {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  const s = Math.max(1, Math.round(durationMs / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function KeptRecordingsList({ recordings, retrying, onRetry, onDiscard }: KeptRecordingsListProps) {
  if (recordings.length === 0) return null;
  return (
    <ul className="pv-kept-recordings" data-testid="kept-recordings">
      {recordings.map((rec) => {
        const busy = retrying.has(rec.id);
        const length = keptRecordingLength(rec.durationMs);
        return (
          <li key={rec.id} className="pv-kept-recording" data-testid="kept-recording">
            <span className="pv-kept-recording-text">
              {`Recording from ${keptRecordingWhen(rec.createdAt)}${length ? ` (${length})` : ""} couldn't be transcribed`}
              <span className="pv-kept-recording-reason">{busy ? "Trying again…" : rec.failure}</span>
            </span>
            <span className="pv-kept-recording-actions">
              <KitButton size="sm" variant="secondary" busy={busy} onClick={() => onRetry(rec.id)}>
                Try again
              </KitButton>
              <KitButton size="sm" variant="danger-quiet" disabled={busy} onClick={() => onDiscard(rec.id)}>
                Discard
              </KitButton>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
