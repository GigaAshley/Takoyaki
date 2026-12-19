/**
 * outside-sends/describe.ts — what a service says about a send that may
 * reach people outside the organisation, in one fixed form the app draws
 * the same way for every service.
 *
 * It carries every recipient and everything the agent chose or wrote: its
 * text, the template it picked, which earlier message it answers or passes
 * on, the files it attached. Nothing the provider adds by itself (a quoted
 * earlier message, filled-in template blanks) belongs here. The person
 * approves exactly this; on Send the request runs again and goes only if it
 * still describes itself the same way.
 *
 * Pure module: no I/O.
 */

import { createHash } from "crypto";
import type { ServiceAttachment } from "../engine/types.js";

export interface OutsideSendRecipient {
  /** How it reaches them, as the person would say it: "To", "Cc", "Bcc", "Attendee". */
  kind: string;
  /** Their address, or a plain description when there's none (e.g. "Everyone who writes in"). */
  address: string;
  /** Outside the organisation, or can't be vouched for. */
  outside: boolean;
}

export interface OutsideSend {
  /** What kind of send, e.g. "Email", "Reply", "Calendar invitation". */
  what: string;
  /** Who it goes out as, when there's a choice (e.g. the from address). */
  from?: string;
  /** Everyone it reaches. */
  recipients: OutsideSendRecipient[];
  /** Everything else the agent chose or wrote, in order: subject, text, template, the message it answers, times. */
  parts: Array<{ label: string; text: string }>;
  /** Files sent with the request that go along: the slot they came in, and the name they go out under. */
  files?: Array<{ slot: string; name: string }>;
  /** Files that go along from elsewhere (a forwarded message's own), by name. */
  otherFiles?: Array<{ name: string }>;
  /**
   * Files that go along from elsewhere, with their bytes, so the person can
   * open them and the press can check they're unchanged (a forwarded
   * message's own files).
   */
  carriedFiles?: Array<{ name: string; ext: string; bytes: Buffer }>;
}

/** Slot names of carried files: never a request's own slot. */
export const carriedSlot = (i: number) => `carried${i + 1}`;
export const isCarriedSlot = (slot: string) => /^carried\d+$/.test(slot);

/** One file the person can open on the card: from the request itself. */
export interface HeldFileFacts {
  slot: string;
  name: string;
  ext: string;
  size: number;
  sha256: string;
}

/** The send as the card shows it: the service's description plus the facts of each file. */
export interface ShownSend extends Omit<OutsideSend, "files"> {
  files: HeldFileFacts[];
}

const MAX_TEXT = 200_000;

/** Why a description can't be held, or null. Services' own mistakes, so they read as such. */
export function describeError(
  send: OutsideSend,
  attachments: Record<string, ServiceAttachment>,
): string | null {
  if (!send.what.trim()) return "a send needs a what";
  if (send.recipients.length === 0)
    return "a send needs at least one recipient";
  for (const r of send.recipients)
    if (!r.kind.trim() || !r.address.trim())
      return "every recipient needs a kind and an address";
  const size = JSON.stringify({ ...send, carriedFiles: undefined }).length;
  if (size > MAX_TEXT * 2) return "the description is too long";
  for (const f of send.files ?? []) {
    if (!attachments[f.slot] || isCarriedSlot(f.slot))
      return `file ${f.slot} wasn't sent with the request`;
  }
  return null;
}

/** The description with each file's facts from the request, as the card shows it. */
export function shownSend(
  send: OutsideSend,
  attachments: Record<string, ServiceAttachment>,
): ShownSend {
  return {
    what: send.what,
    ...(send.from !== undefined ? { from: send.from } : {}),
    recipients: send.recipients.map((r) => ({
      kind: r.kind,
      address: visible(r.address),
      outside: r.outside,
    })),
    parts: send.parts.map((p) => ({ label: p.label, text: visible(p.text) })),
    files: [
      ...(send.files ?? []).map((f) =>
        fileFacts(
          f.slot,
          f.name,
          attachments[f.slot]!.ext,
          attachments[f.slot]!.bytes,
        ),
      ),
      ...(send.carriedFiles ?? []).map((f, i) =>
        fileFacts(carriedSlot(i), f.name, f.ext, f.bytes),
      ),
    ],
    ...(send.otherFiles?.length
      ? { otherFiles: send.otherFiles.map((f) => ({ name: f.name })) }
      : {}),
  };
}

function fileFacts(
  slot: string,
  name: string,
  ext: string,
  bytes: Buffer,
): HeldFileFacts {
  return {
    slot,
    name: visible(name),
    ext,
    size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/** Direction and invisible formatting characters shown, so a name can't pass for another. */
export function visible(text: string): string {
  return text.replace(
    /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g,
    (c) => `[U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}]`,
  );
}

/** Whether anyone it reaches is outside the organisation. */
export const reachesOutside = (send: OutsideSend): boolean =>
  send.recipients.some((r) => r.outside);

/** A stable fingerprint of what the person saw: same send, same fingerprint. */
export function fingerprint(shown: ShownSend): string {
  return createHash("sha256").update(canonical(shown)).digest("hex");
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** One line naming the send, for the conversation and the agent: "Email to a@x.com, b@y.com: Q3 numbers". */
export function oneLine(shown: ShownSend): string {
  const who = shown.recipients.map((r) => r.address);
  const names =
    who.length > 3
      ? `${who.slice(0, 3).join(", ")} and ${who.length - 3} more`
      : who.join(", ");
  const subject = shown.parts.find((p) =>
    /^(subject|title|event)$/i.test(p.label),
  )?.text;
  const short =
    subject && subject.length > 80 ? `${subject.slice(0, 77)}…` : subject;
  return `${shown.what} to ${names}${short ? `: ${short}` : ""}`;
}
