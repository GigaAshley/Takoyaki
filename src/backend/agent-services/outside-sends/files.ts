/**
 * outside-sends/files.ts — the files on a waiting send's card, opened in the
 * app's file window like any other file.
 *
 * File addresses use a reserved host segment the file routes serve
 * themselves (database/routes/pretty-view-fetch-host-file.ts):
 *
 *   <app>/file/.held-send/<held id>/<slot>/<name>
 *
 * Only the person the send waits for can open them, and only while it waits.
 */

import type { Request, Response } from "express";
import {
  attachmentDisposition,
  COMMON_RESPONSE_HEADERS,
  dispatchByExtensionOnly,
  dispatchFromSniff,
  extractExtension,
  parseRangeHeader,
  SNIFF_BYTES,
} from "../../utils/sftp-file-response.js";
import { getHeld, loadFile } from "./store.js";

export const HELD_SEND_FILE_HOST = ".held-send";

const PATH_RE = /^\/([0-9a-f-]{36})\/([a-z][a-z0-9_]{0,31})\/([^/]{1,255})$/;

export type HeldFileRead =
  | { ok: true; bytes: Buffer; filename: string }
  | { ok: false; status: number; error: string };

export async function readHeldFileAt(
  userId: string,
  absolutePath: string,
): Promise<HeldFileRead> {
  const m = PATH_RE.exec(absolutePath);
  if (!m) return { ok: false, status: 404, error: "not_found" };
  const [, id, slot] = m;
  const held = await getHeld(id!);
  if (
    !held ||
    held.userId !== userId ||
    (held.state !== "waiting" && held.state !== "sending")
  ) {
    return { ok: false, status: 404, error: "not_found" };
  }
  const file = held.shown?.files.find((f) => f.slot === slot);
  if (!file) return { ok: false, status: 404, error: "not_found" };
  const bytes = await loadFile(id!, slot!);
  if (!bytes) return { ok: false, status: 404, error: "not_found" };
  return { ok: true, bytes, filename: file.name };
}

/**
 * How a held file is served: pictures, sound, video, PDF and plain text
 * inline; anything else that could carry script (HTML, SVG, XML) as plain
 * text; everything else as a download.
 */
export function heldDispatch(d: {
  contentType: string;
  disposition: "inline" | "attachment";
}): { contentType: string; disposition: "inline" | "attachment" } {
  const t = d.contentType.toLowerCase();
  if (
    /^(image\/(png|jpeg|gif|webp|avif|bmp)|audio\/|video\/|application\/pdf)/.test(
      t,
    )
  )
    return d;
  if (t.startsWith("text/plain"))
    return { contentType: "text/plain; charset=utf-8", disposition: "inline" };
  if (
    /^(text\/|application\/(xml|json|xhtml\+xml|javascript)|image\/svg)/.test(
      t,
    ) ||
    /\+xml/.test(t)
  ) {
    return { contentType: "text/plain; charset=utf-8", disposition: "inline" };
  }
  return { contentType: "application/octet-stream", disposition: "attachment" };
}

export async function serveHeldFileGet(
  req: Request,
  res: Response,
  userId: string,
  absolutePath: string,
): Promise<void> {
  const read = await readHeldFileAt(userId, absolutePath);
  if (read.ok === false) {
    res.set({
      ...COMMON_RESPONSE_HEADERS,
      "content-type": "text/plain; charset=utf-8",
    });
    res.status(read.status).send(read.error);
    return;
  }
  const dispatch = heldDispatch(
    dispatchByExtensionOnly(extractExtension(read.filename)) ??
      dispatchFromSniff(new Uint8Array(read.bytes.subarray(0, SNIFF_BYTES))),
  );
  const total = read.bytes.byteLength;
  const headers: Record<string, string> = {
    ...COMMON_RESPONSE_HEADERS,
    "content-type": dispatch.contentType,
    "accept-ranges": "bytes",
    // The file came from an agent: nothing in it may run as the app (and so press Send).
    ...(dispatch.contentType === "application/pdf"
      ? {}
      : {
          "content-security-policy":
            "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
        }),
  };
  if (dispatch.disposition === "attachment")
    headers["content-disposition"] = attachmentDisposition(read.filename);
  const range =
    typeof req.headers.range === "string"
      ? parseRangeHeader(req.headers.range, total)
      : null;
  if (range === "unsatisfiable") {
    res.set({
      ...COMMON_RESPONSE_HEADERS,
      "content-type": "text/plain; charset=utf-8",
      "content-range": `bytes */${total}`,
    });
    res.status(416).send("range_not_satisfiable");
    return;
  }
  if (range) {
    headers["content-range"] = `bytes ${range.start}-${range.end}/${total}`;
    headers["content-length"] = String(range.end - range.start + 1);
    res.set(headers);
    res.status(206).end(read.bytes.subarray(range.start, range.end + 1));
    return;
  }
  headers["content-length"] = String(total);
  res.set(headers);
  res.status(200).end(read.bytes);
}
