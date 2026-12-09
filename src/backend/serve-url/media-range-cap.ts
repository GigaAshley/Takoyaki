import type http from "node:http";

/**
 * Cap the byte range a media element asks an app for.
 *
 * A `<video>`/`<audio>` element asks for everything from where it is to the
 * end of the file (often hundreds of MB), takes a few MB, then abandons the
 * request and asks again further on. Each abandoned request is a tunnel
 * stream the server is still sending on; the tunnel has to read out the rest
 * before it can close it (channel-bridge.ts), so an uncapped request would
 * mean pulling the whole remaining file across. Capped, the server answers
 * 206 with a Content-Range for the smaller span and the element simply asks
 * for the next span — the media stack already follows Content-Range.
 *
 * Only media-element requests (Sec-Fetch-Dest video/audio) with a single
 * byte range are touched; downloads and anything else keep their range.
 */
export const MEDIA_RANGE_CAP_BYTES = 8 * 1024 * 1024;

const MEDIA_DESTS = new Set(["video", "audio"]);

export function cappedMediaRange(
  range: string | undefined,
  fetchDest: string | string[] | undefined,
  cap: number = MEDIA_RANGE_CAP_BYTES,
): string | null {
  const dest = Array.isArray(fetchDest) ? fetchDest[0] : fetchDest;
  if (!range || !dest || !MEDIA_DESTS.has(dest.toLowerCase())) return null;
  const m = /^\s*bytes\s*=\s*(\d+)\s*-\s*(\d*)\s*$/i.exec(range);
  if (!m) return null;
  const start = Number(m[1]);
  if (!Number.isSafeInteger(start)) return null;
  const capEnd = start + cap - 1;
  if (m[2] !== "") {
    const end = Number(m[2]);
    if (!Number.isSafeInteger(end) || end < start || end <= capEnd) return null;
  }
  return `bytes=${start}-${capEnd}`;
}

/** proxyReq hook step: rewrite the outbound Range header when it should be capped. */
export function capMediaRange(proxyReq: http.ClientRequest, req: http.IncomingMessage): void {
  const headers = req.headers ?? {};
  const capped = cappedMediaRange(headers.range, headers["sec-fetch-dest"]);
  if (capped !== null) proxyReq.setHeader("range", capped);
}
