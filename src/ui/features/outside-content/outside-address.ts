// Outside addresses — anything that isn't the app's own.
//
// A picture whose address points outside the app is fetched the moment it's
// drawn, so whatever a tricked agent packed into that address reaches the
// site with no click. Formatted text therefore never loads outside pictures,
// video or sound, and never opens an outside address without the user
// confirming first (confirm-outside.tsx).
//
// "Own" means this origin (file links, app links, anything relative) or a
// live link to something running on one of the user's machines
// (`<id>-<port>.serve.<this host>`). Those keep working as before.

export type AddressKind =
  /** This app, or a live link served through it. */
  | "own"
  /** An http(s) address on any other site. */
  | "outside"
  /** Inline data the page already holds (data:, blob:) — fetches nothing. */
  | "inline"
  /** Any other scheme (mailto:, tel:, …) or something that doesn't parse. */
  | "other";

const SERVE_LABEL_RE = /^\d{1,10}-\d{1,5}$/;

export function classifyAddress(href: string | null | undefined): AddressKind {
  if (!href || typeof window === "undefined") return "other";
  let u: URL;
  try {
    u = new URL(href, window.location.href);
  } catch {
    return "other";
  }
  if (u.protocol === "data:" || u.protocol === "blob:") return "inline";
  if (u.protocol !== "http:" && u.protocol !== "https:") return "other";
  if (u.origin === window.location.origin) return "own";
  if (u.protocol === "https:" && isServeHost(u.host)) return "own";
  return "outside";
}

/** A live-link host for this instance: `<id>-<port>.serve.<this host>`. */
function isServeHost(host: string): boolean {
  const suffix = `.serve.${window.location.host}`;
  if (!host.endsWith(suffix)) return false;
  return SERVE_LABEL_RE.test(host.slice(0, -suffix.length));
}

/**
 * Whether the page itself may load this as a picture, video or sound: only
 * this origin and inline data. A live link to the user's machine is the
 * user's own, but on another origin the page's backstop refuses it.
 */
export function isDrawableHere(href: string | null | undefined): boolean {
  const kind = classifyAddress(href);
  if (kind === "inline") return true;
  if (kind !== "own") return false;
  return new URL(href!, window.location.href).origin === window.location.origin;
}

export function isOutsideAddress(href: string | null | undefined): boolean {
  return classifyAddress(href) === "outside";
}

/** The address as the browser will use it (encoded, so hidden direction marks show). */
export function normalizedAddress(href: string): string {
  try {
    return new URL(href, window.location.href).href;
  } catch {
    return href;
  }
}

/** The site part of an address, as the confirmation and placeholder show it. */
export function outsideSite(href: string): string {
  try {
    return new URL(href, window.location.href).host;
  } catch {
    return href;
  }
}

/**
 * A picture source list (`srcset`) is safe only when every candidate is the
 * app's own or inline data.
 */
export function srcSetIsOwn(srcSet: string | null | undefined): boolean {
  if (!srcSet) return true;
  return srcSet
    .split(",")
    .map((c) => c.trim().split(/\s+/)[0])
    .filter(Boolean)
    .every((url) => {
      const kind = classifyAddress(url);
      return kind === "own" || kind === "inline";
    });
}
