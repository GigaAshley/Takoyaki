import { useEffect } from "react";
import type * as React from "react";
import type { Components, ExtraProps } from "react-markdown";
import { Film, Image as ImageIcon, Music } from "lucide-react";
import { cn } from "@/lib/utils";
import { classifyAddress, isDrawableHere, outsideSite, srcSetIsOwn } from "./outside-address";
import { confirmOutsideOpen, type OutsideKind } from "./confirm-outside";

// What formatted text draws for addresses: outside links stay links but ask
// before opening; outside pictures, video and sound become a quiet
// placeholder that asks before opening them in a new tab. Every renderer of
// formatted text spreads `outsideSafeComponents` into its components.

type AnchorProps = React.AnchorHTMLAttributes<HTMLAnchorElement>;

/**
 * A link that may lead outside. Looks exactly like any other link; an
 * outside one asks first (plain click, modifier click and middle click
 * alike). The app's own addresses open in a new tab as before.
 */
export function OutsideAwareLink({ href, children, onClick, onAuxClick, ...rest }: AnchorProps) {
  const outside = classifyAddress(href) === "outside";
  const intercept = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!outside || !href) return;
    e.preventDefault();
    void confirmOutsideOpen(href, "link");
  };
  return (
    <a
      {...rest}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-outside-link={outside ? "" : undefined}
      onClick={(e) => {
        onClick?.(e);
        intercept(e);
      }}
      onAuxClick={(e) => {
        onAuxClick?.(e);
        if (e.button === 1) intercept(e);
      }}
    >
      {children}
    </a>
  );
}

const MEDIA_ICON = { picture: ImageIcon, video: Film, sound: Music } as const;
const MEDIA_WORD = { picture: "Picture", video: "Video", sound: "Sound" } as const;

/**
 * Stands in for an outside picture, video or sound: chip-sized on its own
 * line, naming only the site — never the agent's description, which a
 * tricked agent could word as bait. Tapping asks, then opens it in a new tab
 * (a live link to the user's own machine opens without asking).
 */
function OutsideMediaPlaceholder({
  src,
  kind,
  className,
}: {
  src: string;
  kind: Exclude<OutsideKind, "link">;
  className?: string;
}) {
  const Icon = MEDIA_ICON[kind];
  const label = `${MEDIA_WORD[kind]} from ${outsideSite(src)}`;
  return (
    <span className={cn("my-1.5 block", className)}>
      <button
        type="button"
        onClick={() => {
          // A live link to the user's own machine opens without asking.
          if (classifyAddress(src) === "own") window.open(src, "_blank", "noopener,noreferrer");
          else void confirmOutsideOpen(src, kind);
        }}
        className={cn(
          "inline-flex max-w-full cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs",
          "border-[var(--k-hair2)] bg-[var(--k-s1)] text-[var(--k-t2)]",
          "hover:bg-[var(--k-s2)] hover:text-[var(--k-t1)]",
        )}
        data-outside-placeholder={kind}
        title={label}
      >
        <Icon className="size-3.5 shrink-0 opacity-70" aria-hidden />
        <span className="truncate">{label}</span>
      </button>
    </span>
  );
}

function mediaSrc(node: unknown, src: unknown): string | null {
  if (typeof src === "string" && src) return src;
  // <video><source src=…></video>: take the first source child's address.
  const children = (node as { children?: Array<{ tagName?: string; properties?: { src?: unknown } }> })?.children;
  const first = children?.find((c) => c.tagName === "source" && typeof c.properties?.src === "string");
  return (first?.properties?.src as string | undefined) ?? null;
}

function renderMedia(
  tag: "video" | "audio",
  { node, src, children, ...rest }: React.MediaHTMLAttributes<HTMLMediaElement> & { node?: unknown; children?: React.ReactNode },
) {
  const address = mediaSrc(node, src);
  if (address && !isDrawableHere(address) && classifyAddress(address) !== "other") {
    return <OutsideMediaPlaceholder src={address} kind={tag === "video" ? "video" : "sound"} />;
  }
  const Tag = tag;
  return (
    <Tag {...rest} src={typeof src === "string" ? src : undefined}>
      {children}
    </Tag>
  );
}

/** A markdown picture: drawn when it's this app's own, a placeholder when outside. */
export function OutsideSafeImg({ node: _node, src, srcSet, ...rest }: React.ComponentProps<"img"> & ExtraProps) {
  const address = typeof src === "string" ? src : "";
  const kind = classifyAddress(address);
  if (!address || kind === "other") return null;
  // Outside, or a live link on another origin the page won't load anyway.
  if (!isDrawableHere(address)) return <OutsideMediaPlaceholder src={address} kind="picture" />;
  return <img {...rest} src={address} srcSet={srcSetIsOwn(srcSet) ? srcSet : undefined} />;
}

/**
 * Markdown overrides every renderer of formatted text uses: `a`, `img`,
 * `video`, `audio`, `source`. Renderers with their own `a` (the chat's file
 * and app chips) fall back to `OutsideAwareLink` for everything else.
 */
export const outsideSafeComponents: Pick<Components, "a" | "img" | "video" | "audio" | "source"> = {
  a: ({ node: _node, ...props }) => <OutsideAwareLink {...(props as AnchorProps)} />,
  img: OutsideSafeImg,
  video: (props) => renderMedia("video", props as Parameters<typeof renderMedia>[1]),
  audio: (props) => renderMedia("audio", props as Parameters<typeof renderMedia>[1]),
  // <picture><source srcset=…>: an outside candidate would load on its own.
  source: ({ node: _node, src, srcSet, ...rest }) => {
    const srcKind = classifyAddress(typeof src === "string" ? src : null);
    if (srcKind === "outside" || !srcSetIsOwn(srcSet)) return null;
    return <source {...rest} src={src} srcSet={srcSet} />;
  },
};

/**
 * Ask-first for every outside link clicked inside `target` (a document or
 * element) for which `within(link)` holds. Plain, modifier and middle
 * clicks; returns the cleanup.
 */
function guardLinks(target: Document | HTMLElement, within: (a: HTMLAnchorElement) => boolean): () => void {
  const onClick = (e: Event) => {
    const me = e as MouseEvent;
    if (me.type === "auxclick" && me.button !== 1) return;
    const el = me.target as { closest?: (s: string) => Element | null } | null;
    const a = typeof el?.closest === "function" ? el.closest("a[href]") : null;
    if (!a || a.localName !== "a" || !within(a as HTMLAnchorElement)) return;
    const href = (a as HTMLAnchorElement).href;
    if (classifyAddress(href) !== "outside") return;
    me.preventDefault();
    me.stopImmediatePropagation();
    void confirmOutsideOpen(href, "link");
  };
  target.addEventListener("click", onClick, true);
  target.addEventListener("auxclick", onClick, true);
  return () => {
    target.removeEventListener("click", onClick, true);
    target.removeEventListener("auxclick", onClick, true);
  };
}

/** Ask-first for outside links in a frame's document the app can reach (same-origin). */
export function guardFrameLinks(doc: Document): () => void {
  return guardLinks(doc, () => true);
}

/**
 * For formatted text drawn by a library rather than by our markdown
 * overrides: any click on an outside link inside `root` (or, with
 * `alsoWithin`, inside elements matching that selector — a library's popups
 * on document.body) asks first instead of following the link.
 */
export function useOutsideLinkGuard(
  root: React.RefObject<HTMLElement | null>,
  alsoWithin?: string,
): void {
  useEffect(
    () =>
      guardLinks(
        document,
        (a) => root.current?.contains(a) === true || (alsoWithin ? a.closest(alsoWithin) !== null : false),
      ),
    [root, alsoWithin],
  );
}
