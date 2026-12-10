// Files attached in the new-conversation pane. On Send they're put on the
// agent's machine first — one upload each, before the agent is made — and the
// first message becomes the words plus the landed files, in exactly the form a
// conversation's own upload sends, so it reaches the newborn's inbox with the
// rest of its birth whether or not its conversation is ever opened.

import {
  classifyFilenameRejection,
  formatInjectedUserTurn,
  MAX_PER_BATCH_BYTES,
  MAX_PER_FILE_BYTES,
} from "@/api/pretty-view-upload-protocol";
import {
  BirthAttachmentError,
  uploadBirthAttachment,
  type LandedBirthAttachment,
} from "@/api/identities-api";
import type { StagedAttachment } from "@/features/pretty-view/use-pretty-view-uploads";

/** At most this many files go with one message (the upload's own cap). */
export const MAX_FILES_PER_MESSAGE = 32;

export class AttachmentUploadFailed extends Error {
  constructor(
    readonly tempId: string | null,
    readonly reason: string,
    readonly userText: string,
  ) {
    super(userText);
  }
}

/** Why a file can't go, in words, or null when it can. */
function refusalFor(file: File): string | null {
  if (classifyFilenameRejection(file.name) !== "ok") {
    return `“${file.name}” has a name that can't be uploaded — rename it and attach it again.`;
  }
  if (file.size > MAX_PER_FILE_BYTES) {
    return `“${file.name}” is bigger than the 500 MB limit for one file.`;
  }
  return null;
}

function failureText(file: File, err: unknown): string {
  const reason = err instanceof BirthAttachmentError ? err.reason : "unknown";
  if (reason === "per_file_size_overflow" || reason === "http_413") {
    return `Couldn't upload “${file.name}” — it's bigger than the 500 MB limit for one file.`;
  }
  if (reason === "invalid_filename" || reason === "delimiter_collision") {
    return `Couldn't upload “${file.name}” — its name can't be used. Rename it and attach it again.`;
  }
  if (reason === "network" || reason === "sftp_error" || reason === "http_502" || reason === "http_504") {
    return `Couldn't upload “${file.name}” — the machine couldn't be reached. Try again in a moment.`;
  }
  return `Couldn't upload “${file.name}” — something went wrong. Try again in a moment.`;
}

/**
 * Upload every file, one after another, reporting progress per file. Files
 * already landed on this machine by an earlier try (`landed`, keyed by
 * tempId) aren't sent again. Throws AttachmentUploadFailed naming the file
 * that failed (null when the set as a whole can't go).
 */
export async function uploadAttachments(opts: {
  hostId: number;
  attachments: StagedAttachment[];
  landed: Map<string, LandedBirthAttachment>;
  onProgress: (tempId: string, bytesUploaded: number) => void;
  onLanded: (tempId: string) => void;
  signal: AbortSignal;
  upload?: typeof uploadBirthAttachment;
}): Promise<LandedBirthAttachment[]> {
  const upload = opts.upload ?? uploadBirthAttachment;
  if (opts.attachments.length > MAX_FILES_PER_MESSAGE) {
    throw new AttachmentUploadFailed(
      null,
      "too_many_files",
      `At most ${MAX_FILES_PER_MESSAGE} files can go with one message — remove some and try again.`,
    );
  }
  const total = opts.attachments.reduce((n, a) => n + a.file.size, 0);
  if (total > MAX_PER_BATCH_BYTES) {
    throw new AttachmentUploadFailed(null, "batch_size_overflow", "These files add up to more than the 2 GB limit for one message.");
  }
  for (const a of opts.attachments) {
    const refusal = refusalFor(a.file);
    if (refusal !== null) throw new AttachmentUploadFailed(a.tempId, "refused", refusal);
  }

  const out: LandedBirthAttachment[] = [];
  for (const a of opts.attachments) {
    const already = opts.landed.get(a.tempId);
    if (already) {
      out.push(already);
      opts.onLanded(a.tempId);
      continue;
    }
    try {
      const landed = await upload(opts.hostId, a.file, (n) => opts.onProgress(a.tempId, n), opts.signal);
      opts.landed.set(a.tempId, landed);
      out.push(landed);
      opts.onLanded(a.tempId);
    } catch (err) {
      const reason = err instanceof BirthAttachmentError ? err.reason : "unknown";
      throw new AttachmentUploadFailed(a.tempId, reason, failureText(a.file, err));
    }
  }
  return out;
}

/** The first message: the words, then the landed files, as a conversation sends them. */
export function firstMessageWithFiles(words: string, files: LandedBirthAttachment[]): string {
  return formatInjectedUserTurn({
    caption: words,
    files: files.map((f) => ({
      filename: f.filename,
      size: f.size,
      mimetype: f.mimetype,
      uploadTimestamp: f.uploadTimestamp,
      landingPath: f.landingPath,
    })),
  });
}
