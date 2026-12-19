import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Download, ImageOff, Paperclip } from "lucide-react";
import type { FileModeViewProps } from "../registry";
import { FileView } from "../FileView";
import { isTextByName } from "../registry";
import { parseMail, type MailAttachment, type MailMessage } from "./mail-model";
import { emailPicturePolicy, remoteSites, safeEmailDocument } from "./mail-html";
import { formatBytes } from "../data/columnar/columnar-source";
import { saveFile } from "@/lib/save-file";
import { getBasePath } from "@/lib/base-path";
import { kitConfirm } from "@/components/kit";
import { systemLogger } from "@/lib/frontend-logger";
import { isOutsideAddress } from "@/features/outside-content/outside-address";
import { confirmOutsideOpen } from "@/features/outside-content/confirm-outside";

/**
 * Email viewer (.eml, Outlook .msg), view-only. The HTML body is sanitized
 * and shown in its own sandboxed page (public/mail-frame/) whose CSP blocks
 * remote images until the reader confirms loading them. Attachments open in
 * Skynet's own viewers (or download).
 */

/** Ask before loading an email's remote pictures, naming where they come from. */
async function confirmRemoteImages(sites: string[]): Promise<boolean> {
  const ok = await kitConfirm({
    title: "Load remote images?",
    body: (
      <span className="block" data-testid="email-remote-confirm">
        <span className="block">
          {sites.length === 1 ? "This email's pictures come from a site outside this app:" : "This email's pictures come from sites outside this app:"}
        </span>
        <span className="mt-2 block break-all font-mono text-xs" style={{ color: "var(--k-t2)" }}>
          {sites.map((s) => (
            <span key={s} className="block">{s}</span>
          ))}
        </span>
        <span className="mt-2 block">Loading them tells those sites you opened this email, and sends them anything in the pictures' addresses.</span>
      </span>
    ),
    confirmLabel: "Continue",
    cancelLabel: "Cancel",
  });
  systemLogger.info("[outside] email remote images", {
    operation: "outside_email_images",
    siteCount: sites.length,
    decision: ok ? "continue" : "cancel",
  });
  return ok;
}

/**
 * The email body in its own page: the frame says when it's ready, then gets
 * the sanitized document and the picture policy to write ahead of it. Only
 * this frame's first "ready" is answered — the email goes out once. Links to
 * other sites clicked in the email come back here to be confirmed.
 */
function EmailBodyFrame({ doc, allowRemote }: { doc: string; allowRemote: boolean }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    let sent = false;
    const onMessage = (e: MessageEvent) => {
      const win = frameRef.current?.contentWindow;
      if (!win || e.source !== win) return;
      const data = e.data as { type?: unknown; href?: unknown } | null;
      // A link in the email to another site: ask before opening it.
      if (data?.type === "mail-frame:open") {
        if (typeof data.href === "string" && isOutsideAddress(data.href)) void confirmOutsideOpen(data.href, "link");
        return;
      }
      if (sent || data?.type !== "mail-frame:ready") return;
      sent = true;
      // The frame's origin is opaque (sandboxed), so it can't be named.
      win.postMessage({ type: "mail-frame:show", html: doc, policy: emailPicturePolicy(allowRemote) }, "*");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [doc, allowRemote]);
  return (
    <iframe
      ref={frameRef}
      title="Email body"
      // Only the page's own script runs (allowed by hash; its policy blocks
      // any in the email); no same-origin access; links open in new tabs.
      sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
      src={`${getBasePath()}/mail-frame/frame.html`}
      className="h-full w-full border-0 bg-white"
      data-testid="email-body"
    />
  );
}

const MAX_BYTES = 50 * 1024 * 1024;

function download(att: MailAttachment) {
  saveFile({ filename: att.filename, source: { blob: new Blob([att.bytes as BlobPart], { type: att.mimeType }) } });
}

function AttachmentView({ att, onBack }: { att: MailAttachment; onBack: () => void }): JSX.Element {
  const url = useMemo(() => URL.createObjectURL(new Blob([att.bytes as BlobPart], { type: att.mimeType })), [att]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  const text = useMemo(() => {
    if (!isTextByName(att.filename) && !att.mimeType.startsWith("text/")) return null;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(att.bytes);
    } catch {
      return null;
    }
  }, [att]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-[#2e2a22] px-2 py-1 text-[12px]">
        <button type="button" onClick={onBack} className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-[#2a251c]">
          <ArrowLeft size={13} aria-hidden /> Back to message
        </button>
        <span className="truncate text-[#a89a80]">{att.filename}</span>
      </div>
      <div className="min-h-0 flex-1">
        <FileView
          filename={att.filename}
          state={{ status: "ready", data: { content: text ?? "", mtime: 0, isText: text !== null, bytes: att.bytes } }}
          mediaUrl={url}
          downloadUrl={url}
        />
      </div>
    </div>
  );
}

export default function EmailViewer({ filename, src }: FileModeViewProps): JSX.Element {
  const [mail, setMail] = useState<MailMessage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [allowRemote, setAllowRemote] = useState(false);
  const [showHeaders, setShowHeaders] = useState(false);
  const [openAtt, setOpenAtt] = useState<MailAttachment | null>(null);

  useEffect(() => {
    if (!src) return;
    const ctrl = new AbortController();
    setMail(null);
    setError(null);
    setAllowRemote(false);
    setOpenAtt(null);
    (async () => {
      try {
        const res = await fetch(src, { credentials: "same-origin", signal: ctrl.signal });
        if (!res.ok) throw new Error(`Couldn't download the email (HTTP ${res.status}).`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength > MAX_BYTES) throw new Error("This email is too large to open here (over 50 MB).");
        const parsed = await parseMail(filename, bytes);
        if (!ctrl.signal.aborted) setMail(parsed);
      } catch (err) {
        if (!ctrl.signal.aborted) setError(err instanceof Error && /^(Couldn't|This)/.test(err.message) ? err.message : "This email couldn't be read.");
      }
    })();
    return () => ctrl.abort();
  }, [src, filename]);

  const doc = useMemo(() => (mail?.html ? safeEmailDocument(mail.html, mail.inline) : null), [mail]);
  const sites = useMemo(() => (doc ? remoteSites(doc) : []), [doc]);
  const remote = sites.length > 0;

  if (error) return <div className="p-8 text-center text-sm text-[#cfc8b8]" data-testid="email-error">{error}</div>;
  if (!mail) return <div className="p-6 text-center text-sm text-[#a89a80]">Opening email…</div>;
  if (openAtt) return <AttachmentView att={openAtt} onBack={() => setOpenAtt(null)} />;

  const row = (label: string, value: string | null | undefined) =>
    value ? (
      <div className="flex gap-2">
        <span className="w-10 shrink-0 text-[#7d725f]">{label}</span>
        <span className="min-w-0 break-words">{value}</span>
      </div>
    ) : null;

  return (
    <div className="flex h-full min-h-[420px] flex-col text-[13px] text-[#e8e4d8]" data-testid="email-viewer">
      <div className="border-b border-[#2e2a22] px-4 py-3">
        <div className="mb-1.5 text-[16px] font-semibold text-[#fbf5e8]" data-testid="email-subject">{mail.subject || "(no subject)"}</div>
        <div className="flex flex-col gap-0.5 text-[12.5px]">
          {row("From", mail.from)}
          {row("To", mail.to.join(", "))}
          {row("Cc", mail.cc.join(", "))}
          {row("Date", mail.date?.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" }))}
        </div>
        {mail.headers.length ? (
          <button type="button" onClick={() => setShowHeaders(!showHeaders)} className="mt-1 text-[11.5px] text-[#9fb4e8] hover:underline">
            {showHeaders ? "Hide all headers" : "Show all headers"}
          </button>
        ) : null}
        {showHeaders ? (
          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-[#13151c] p-2 font-mono text-[11px] text-[#cfc8b8]" data-testid="email-headers">
            {mail.headers.map(([k, v]) => `${k}: ${v}`).join("\n")}
          </pre>
        ) : null}
      </div>
      {mail.attachments.length ? (
        <div className="flex flex-wrap gap-1.5 border-b border-[#2e2a22] px-4 py-2" data-testid="email-attachments">
          {mail.attachments.map((att, i) => (
            <div key={i} className="flex items-center overflow-hidden rounded border border-[#3a3428] text-[12px]">
              <button type="button" onClick={() => setOpenAtt(att)} className="inline-flex items-center gap-1.5 px-2 py-1 hover:bg-[#2a251c]" title="Open">
                <Paperclip size={12} aria-hidden />
                <span className="max-w-[16rem] truncate">{att.filename}</span>
                <span className="text-[#7d725f]">{formatBytes(att.bytes.byteLength)}</span>
              </button>
              <button type="button" onClick={() => download(att)} className="border-l border-[#3a3428] px-1.5 py-1 hover:bg-[#2a251c]" aria-label={`Download ${att.filename}`} title="Download">
                <Download size={12} aria-hidden />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {remote && !allowRemote ? (
        <div className="flex items-center gap-2 border-b border-[#2e2a22] bg-[#24201a] px-4 py-1.5 text-[12px] text-[#d9b98a]" data-testid="email-remote-blocked">
          <ImageOff size={13} aria-hidden />
          Remote images are blocked to protect your privacy.
          <button
            type="button"
            onClick={() => {
              void confirmRemoteImages(sites).then((ok) => ok && setAllowRemote(true));
            }}
            className="rounded border border-[#5a4a2a] px-2 py-0.5 text-[#f0dcb4] hover:bg-[#3a3020]">
            Load remote images
          </button>
        </div>
      ) : null}
      <div className="min-h-0 flex-1">
        {doc ? (
          <EmailBodyFrame key={allowRemote ? "remote" : "local"} doc={doc} allowRemote={allowRemote} />
        ) : (
          <pre className="h-full overflow-auto whitespace-pre-wrap break-words px-4 py-3 font-sans text-[13.5px] leading-relaxed" data-testid="email-text">
            {mail.text || "(no message body)"}
          </pre>
        )}
      </div>
    </div>
  );
}
