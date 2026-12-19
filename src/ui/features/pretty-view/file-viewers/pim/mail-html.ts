import DOMPurify from "dompurify";

/**
 * An HTML email body made safe to show: sanitized (no scripts, handlers,
 * forms, meta refresh, frames), inline cid: images resolved, and wrapped in
 * a document whose CSP allows no scripts and — unless the reader asks —
 * no remote images (tracking pixels). Shown in its own sandboxed page
 * (public/mail-frame/), so the app page's rules don't apply to it.
 */

const REMOTE_URL = /(?:(?:src|background)\s*=\s*["']?\s*|url\(\s*["']?\s*)(https?:\/\/[^\s"'()<>]+)/gi;

/** The sites an email's remote pictures would load from, in first-seen order. */
export function remoteSites(html: string): string[] {
  const sites = new Set<string>();
  for (const m of html.matchAll(REMOTE_URL)) {
    try {
      sites.add(new URL(m[1]).host);
    } catch {
      // Not a real address; nothing would load from it.
    }
  }
  return [...sites];
}

export function safeEmailDocument(html: string, inline: Record<string, string>, allowRemote: boolean): string {
  const resolved = html.replace(/cid:([^"')\s>]+)/gi, (m, id: string) => inline[decodeURIComponent(id)] ?? inline[id] ?? m);
  const clean = DOMPurify.sanitize(resolved, {
    WHOLE_DOCUMENT: true,
    ADD_TAGS: ["style"],
    FORBID_TAGS: ["form", "input", "button", "textarea", "select", "meta", "link", "base", "iframe", "frame", "object", "embed"],
    FORBID_ATTR: ["srcset"],
  }) as string;
  const imgSrc = allowRemote ? "data: https: http:" : "data:";
  const head =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${imgSrc}; style-src 'unsafe-inline'; font-src data:">` +
    `<base target="_blank">` +
    `<style>html{background:#fff;color:#1f1f1f;font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}body{margin:12px 16px;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>`;
  return clean.includes("<head>") ? clean.replace("<head>", `<head>${head}`) : `<!doctype html><html><head>${head}</head><body>${clean}</body></html>`;
}
