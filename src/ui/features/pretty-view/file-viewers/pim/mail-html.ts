import DOMPurify from "dompurify";

/**
 * An HTML email body made safe to show: sanitized (no scripts, handlers,
 * forms, meta refresh, frames) and inline cid: images resolved. It's shown in
 * its own sandboxed page (public/mail-frame/), which writes the picture
 * policy (`emailPicturePolicy`) ahead of the email so nothing in the email
 * can move or hide it: no remote pictures (tracking pixels) unless the reader
 * asks. The app page's own rules don't apply there.
 */

/** The policy the email page writes first: remote pictures only once allowed. */
export function emailPicturePolicy(allowRemote: boolean): string {
  const imgSrc = allowRemote ? "data: https: http:" : "data:";
  return `default-src 'none'; img-src ${imgSrc}; style-src 'unsafe-inline'; font-src data:`;
}

export function safeEmailDocument(html: string, inline: Record<string, string>): string {
  const resolved = html.replace(/cid:([^"')\s>]+)/gi, (m, id: string) => inline[decodeURIComponent(id)] ?? inline[id] ?? m);
  const clean = DOMPurify.sanitize(resolved, {
    WHOLE_DOCUMENT: true,
    ADD_TAGS: ["style"],
    FORBID_TAGS: ["form", "input", "button", "textarea", "select", "meta", "link", "base", "iframe", "frame", "object", "embed"],
    FORBID_ATTR: ["srcset"],
  }) as string;
  const head =
    `<base target="_blank">` +
    `<style>html{background:#fff;color:#1f1f1f;font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}body{margin:12px 16px;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>`;
  return clean.includes("<head>") ? clean.replace("<head>", `<head>${head}`) : `<!doctype html><html><head>${head}</head><body>${clean}</body></html>`;
}

// Where a picture's address can sit in a sanitized email: attributes, and
// url(…) / image-set("…") in styles.
const PICTURE_ATTRS = ["src", "background", "poster", "href", "xlink:href"];
const CSS_URL = /url\(\s*["']?([^"')\s]+)|image-set\(\s*["']([^"']+)/gi;
const LOCAL_BASE = "https://email.invalid/";

/**
 * The sites an email's remote pictures would load from, read from the
 * sanitized document the reader would see (entities decoded, `//host`
 * addresses resolved), in first-seen order. Links aren't pictures and don't
 * count.
 */
export function remoteSites(cleanDoc: string): string[] {
  const doc = new DOMParser().parseFromString(cleanDoc, "text/html");
  const sites = new Set<string>();
  const add = (raw: string | null) => {
    if (!raw) return;
    try {
      const u = new URL(raw.trim(), LOCAL_BASE);
      if ((u.protocol === "https:" || u.protocol === "http:") && u.origin !== new URL(LOCAL_BASE).origin) sites.add(u.host);
    } catch {
      // Not a real address; nothing would load from it.
    }
  };
  const addCss = (css: string) => {
    for (const m of css.matchAll(CSS_URL)) add(m[1] ?? m[2]);
  };
  for (const el of doc.querySelectorAll("*")) {
    const tag = el.localName;
    for (const name of PICTURE_ATTRS) {
      // A link's href is a link, not a picture; only SVG picture references count.
      if ((name === "href" || name === "xlink:href") && tag !== "image" && tag !== "use" && tag !== "feimage") continue;
      add(el.getAttribute(name));
    }
    const style = el.getAttribute("style");
    if (style) addCss(style);
    if (tag === "style") addCss(el.textContent ?? "");
  }
  return [...sites];
}
