import { kitConfirm } from "@/components/kit";
import { systemLogger } from "@/lib/frontend-logger";
import { normalizedAddress, outsideSite } from "./outside-address";

// The one confirmation every way out of the app goes through: an outside
// link, a blocked picture / video / sound, a link printed in a terminal. The
// site's name large, the full address small beneath it so nothing in it is
// hidden, Continue and Cancel. No "don't ask again" — a remembered site is
// one a tricked agent can aim at. Continue opens the address in a new tab;
// a confirmed picture is never drawn inside the app.

export type OutsideKind = "link" | "picture" | "video" | "sound";

const LEAD: Record<OutsideKind, string> = {
  link: "This link goes to a site outside this app.",
  picture: "This picture is on a site outside this app. It opens in a new tab.",
  video: "This video is on a site outside this app. It opens in a new tab.",
  sound: "This sound is on a site outside this app. It opens in a new tab.",
};

// A double tap shouldn't stack two dialogs for the same address.
const pending = new Set<string>();

function OutsideAddress({ href }: { href: string }) {
  return (
    <code
      className="mt-2 block max-h-40 overflow-auto break-all rounded-md px-2 py-1.5 font-mono text-xs"
      style={{ background: "var(--k-s2)", color: "var(--k-t2)" }}
      data-testid="outside-address"
    >
      {href}
    </code>
  );
}

/** Ask, then open `href` in a new tab if the user continues. Resolves whether it opened. */
export async function confirmOutsideOpen(raw: string, kind: OutsideKind = "link"): Promise<boolean> {
  // Shown and opened as the browser reads it, so the address seen is the
  // address used.
  const href = normalizedAddress(raw);
  if (pending.has(href)) return false;
  pending.add(href);
  const site = outsideSite(href);
  try {
    const ok = await kitConfirm({
      title: `Open ${site}?`,
      body: (
        // Spans: the dialog puts the body inside a paragraph.
        <span className="block" data-testid="outside-confirm">
          <span className="block">{LEAD[kind]}</span>
          <span className="mt-2 block">
            Only continue if you trust it. Everything in the address below is sent to that site.
          </span>
          <OutsideAddress href={href} />
        </span>
      ),
      confirmLabel: "Continue",
      cancelLabel: "Cancel",
    });
    // The site only — the address itself may carry the very data at stake.
    systemLogger.info("[outside] confirm", {
      operation: "outside_confirm",
      kind,
      site,
      decision: ok ? "continue" : "cancel",
    });
    if (ok) window.open(href, "_blank", "noopener,noreferrer");
    return ok;
  } finally {
    pending.delete(href);
  }
}
