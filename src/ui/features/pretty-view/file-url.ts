/**
 * Skynet file URLs: `<origin>/file/<host>/<abs-path>`.
 *
 * The chat renders same-origin file URLs as FileChips; a file pane is keyed
 * by the (host, path) pair the URL carries and rebuilds the URL from it.
 */

/** Longest host segment / path a file pane accepts (URL-fragment safety). */
export const FILE_PANE_MAX_HOST = 253;
export const FILE_PANE_MAX_PATH = 4096;
const FILE_HOST_RE = /^[a-zA-Z0-9._-]+$/;

// Returns true iff `href` is a Skynet-served file URL on THIS same origin.
// Anchoring to `window.location.origin` closes an assistant-plants-tracking-
// -pixel attack: an untrusted markdown link like
// `https://attacker.tld/file/x/tracker.png` would otherwise render as a
// FileChip whose <img src> fires a cookie-bearing request to attacker.tld,
// leaking the user's presence. Same-origin URLs go through Skynet's own
// backend, which already enforces host permissions.
export function isSkynetFileUrl(href: string | undefined): boolean {
  if (!href) return false;
  if (typeof window === "undefined") return false;
  const prefix = `${window.location.origin}/file/`;
  return href.startsWith(prefix);
}

/**
 * Build a Skynet file URL from a host name and an absolute landing path.
 * Encodes each path segment defensively so filenames with spaces, unicode,
 * or reserved URL characters (`?` `#` `%` `&`) survive without injecting
 * query / fragment syntax into the URL. The `/` separator is preserved.
 */
export function buildSkynetFileUrl(hostName: string, landingPath: string): string {
  const encodedHost = encodeURIComponent(hostName);
  const encodedPath = landingPath
    .split("/")
    .filter((seg) => seg.length > 0)
    .map(encodeURIComponent)
    .join("/");
  return `${window.location.origin}/file/${encodedHost}/${encodedPath}`;
}

/**
 * A Skynet file URL made unique to one showing of the file, for media
 * sources (`<img>` / `<audio>` / `<video>` / URL-loaded viewers). Browsers
 * keep images already shown on the page keyed by URL alone, ignoring the
 * route's no-store — so an agent that overwrites a file and re-sends the
 * same link would show the old picture. A `v` query (ignored by the route)
 * per message gives each showing its own bytes. Other URLs, and a missing
 * version, pass through unchanged.
 */
export function withFileVersion(url: string, version: string | number | null | undefined): string {
  if (version === null || version === undefined || version === "") return url;
  if (!isSkynetFileUrl(url)) return url;
  try {
    const u = new URL(url);
    u.searchParams.set("v", String(version));
    return u.toString();
  } catch {
    return url;
  }
}

/** True when (host, path) is a well-formed file-pane address. */
export function isValidFileAddress(host: unknown, path: unknown): host is string {
  return (
    typeof host === "string" &&
    host.length > 0 &&
    host.length <= FILE_PANE_MAX_HOST &&
    FILE_HOST_RE.test(host) &&
    typeof path === "string" &&
    path.startsWith("/") &&
    path.length <= FILE_PANE_MAX_PATH
  );
}

/**
 * Split a same-origin Skynet file URL into its host segment and decoded
 * absolute path. Null for anything else (other origins, malformed escapes,
 * a missing path).
 */
export function parseSkynetFileUrl(href: string): { host: string; path: string } | null {
  if (!isSkynetFileUrl(href)) return null;
  let pathname: string;
  try {
    pathname = new URL(href).pathname;
  } catch {
    return null;
  }
  const m = /^\/file\/([^/]+)(\/.+)$/.exec(pathname);
  if (!m) return null;
  let host: string;
  let path: string;
  try {
    host = decodeURIComponent(m[1]);
    path = m[2]
      .split("/")
      .map((seg) => decodeURIComponent(seg))
      .join("/");
  } catch {
    return null;
  }
  return isValidFileAddress(host, path) ? { host, path } : null;
}

/** Last path segment — the file's name. */
export function fileNameOfPath(path: string): string {
  const segs = path.split("/").filter(Boolean);
  return segs.length > 0 ? segs[segs.length - 1] : "file";
}

/**
 * Drag payload a FileChip writes: JSON `{ host, path, filename, origin? }`.
 * `origin` is the encoded tab spec of the conversation the chip sits in.
 * Never paired with text/plain (stray-drag hardening, same as app tiles).
 */
export const FILE_CHIP_MIME = "application/x-skynet-file-chip";

export interface FileChipDragPayload {
  host: string;
  path: string;
  filename: string;
  origin?: string | null;
}

const MAX_ORIGIN = 1024;

/** Parse + validate a FILE_CHIP_MIME payload. Null when malformed. */
export function parseFileChipPayload(json: string): FileChipDragPayload | null {
  if (!json) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!isValidFileAddress(r.host, r.path)) return null;
  const path = r.path as string;
  const filename =
    typeof r.filename === "string" && r.filename.trim().length > 0
      ? r.filename.trim().slice(0, 255)
      : fileNameOfPath(path);
  const origin =
    typeof r.origin === "string" && r.origin.length > 0 && r.origin.length <= MAX_ORIGIN
      ? r.origin
      : null;
  return { host: r.host, path, filename, origin };
}

/**
 * Window event a Files tab's "Open in split view" fires; AppShell opens a
 * file pane for `file` — to the right of `beside`'s conversation when given
 * (the agent window), else beside the focused pane.
 */
export const OPEN_FILE_PANE_EVENT = "skynet:open-file-pane";

export interface OpenFilePaneDetail {
  file: FileChipDragPayload;
  beside?: { hostId: number; identityKey: string } | null;
}

export function requestFilePane(detail: OpenFilePaneDetail): void {
  window.dispatchEvent(new CustomEvent(OPEN_FILE_PANE_EVENT, { detail }));
}

/** Start of a markdown link destination that is a Skynet file URL. */
const FILE_LINK_START_RE = /\]\(https?:\/\/[^/\s()]+\/file\//g;
/** Trailing CommonMark link title — `"t"`, `'t'` or `(t)` — after whitespace. */
const LINK_TITLE_RE = /[ \t]+("[^"]*"|'[^']*'|\([^()]*\))$/;
/** Opening / closing code fence, after any blockquote markers. */
const FENCE_RE = /^(?:\s*>)*\s{0,3}(`{3,}|~{3,})/;

/**
 * End of the destination starting at `start` — the `)` that closes the link,
 * balancing nested parens and skipping backslash escapes the way CommonMark
 * does. -1 when the line ends first.
 */
function linkDestinationEnd(line: string, start: number): number {
  let depth = 0;
  for (let i = start; i < line.length; i++) {
    const c = line[i];
    if (c === "\\") i++;
    else if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/**
 * Percent-encode the whitespace in a link destination that only fails to
 * parse because of it. A destination that is already valid — no whitespace
 * once a title and trailing whitespace are set aside — is returned as is.
 */
function repairDestination(raw: string): string {
  const trailing = /[ \t]*$/.exec(raw)![0];
  let dest = raw.slice(0, raw.length - trailing.length);
  let title = "";
  const t = LINK_TITLE_RE.exec(dest);
  if (t) {
    title = t[0];
    dest = dest.slice(0, t.index);
  }
  if (!/[ \t]/.test(dest)) return raw;
  return dest.replace(/ /g, "%20").replace(/\t/g, "%09") + title + trailing;
}

/** Repair the file links in one line of prose, leaving inline code alone. */
function repairLine(line: string): string {
  // Split out inline code spans (a backtick run closed by an equal run).
  const parts = line.split(/(`+)/);
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (i % 2 === 1) {
      const close = parts.indexOf(p, i + 2);
      if (close !== -1) {
        out += parts.slice(i, close + 1).join("");
        i = close;
        continue;
      }
      out += p;
      continue;
    }
    out += repairProse(p);
  }
  return out;
}

function repairProse(text: string): string {
  if (!text.includes("/file/")) return text;
  let out = "";
  let pos = 0;
  FILE_LINK_START_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_LINK_START_RE.exec(text)) !== null) {
    const destStart = m.index + 2;
    const end = linkDestinationEnd(text, destStart);
    if (end === -1) continue;
    out += text.slice(pos, destStart) + repairDestination(text.slice(destStart, end));
    pos = end;
    FILE_LINK_START_RE.lastIndex = end;
  }
  return out + text.slice(pos);
}

/**
 * Repair markdown links to Skynet file URLs whose path holds literal spaces:
 * `[x](https://…/file/host/a b.xlsx)`. CommonMark forbids spaces in a link
 * destination, so the link fails to parse and GFM's autolinker grabs the bare
 * URL up to the first space — a chip for a file that doesn't exist. Such
 * destinations get their whitespace percent-encoded (the chip decodes it
 * back); links that already parse, fenced code and inline code are left as
 * they are.
 */
export function encodeFileLinkSpaces(text: string): string {
  if (!text.includes("/file/")) return text;
  let fence: { char: string; len: number } | null = null;
  return text
    .split("\n")
    .map((line) => {
      const f = FENCE_RE.exec(line);
      if (f) {
        const run = f[1];
        if (!fence) fence = { char: run[0], len: run.length };
        else if (
          run[0] === fence.char &&
          run.length >= fence.len &&
          line.slice(f[0].length).trim() === ""
        ) fence = null;
        return line;
      }
      return fence ? line : repairLine(line);
    })
    .join("\n");
}
