// A send that would reach people outside the organisation, waiting for this
// person's press. It sits where the agent's question would (above the compose
// box) and comes before it. Everything on it is what the server holds: every
// recipient, and everything the agent chose or wrote, never the agent's own
// account of it. Its Send and Don't send are its own: they never touch the
// compose box, and the compose box never decides a card. One card at a time,
// oldest first, each decided on its own. Look: approval.css.
import { useEffect, useRef, useState } from "react";
import { FileText, ShieldAlert } from "lucide-react";
import { KitButton } from "@/components/kit";
import { decideHeldSend, type HeldSend } from "@/api/outside-sends-api";
import { refreshHeldSends } from "@/state/held-sends-store";
import { heldFileUrl } from "./held-file-url";
import "./approval.css";


function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface ApprovalCardProps {
  /** This conversation's waiting sends, oldest first. */
  waiting: readonly HeldSend[];
  /** Open one of the card's files in the file window. */
  onOpenFile?: (url: string, filename: string) => void;
}

/** A card's buttons stay off this long after it appears, so a press meant for another can't land on it. */
const ARM_MS = 1500;

export function ApprovalCard({ waiting, onOpenFile }: ApprovalCardProps) {
  const send = waiting[0];
  // The card this one replaced, if any: a different send now sits here.
  const shownBefore = useRef<string | null>(null);
  const [replaced, setReplaced] = useState(false);
  const [armed, setArmed] = useState(false);
  const id = send?.id ?? null;
  useEffect(() => {
    if (!id) return;
    setReplaced(shownBefore.current !== null && shownBefore.current !== id);
    shownBefore.current = id;
    setArmed(false);
    const t = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(t);
  }, [id]);
  if (!send || !send.shown) return null;
  return (
    <OneCard
      key={send.id}
      send={send}
      count={waiting.length}
      replaced={replaced}
      armed={armed}
      onOpenFile={onOpenFile}
    />
  );
}

function OneCard({
  send,
  count,
  replaced,
  armed,
  onOpenFile,
}: {
  send: HeldSend;
  count: number;
  replaced: boolean;
  armed: boolean;
  onOpenFile?: (url: string, filename: string) => void;
}) {
  const [busy, setBusy] = useState<{ id: string; send: boolean } | null>(null);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);
  if (!send.shown) return null;
  const shown = send.shown;
  const sending = send.state === "sending" || busy?.id === send.id;

  async function press(go: boolean) {
    setBusy({ id: send.id, send: go });
    setError(null);
    console.info({
      operation: "outside_send_press",
      heldId: send.id,
      send: go,
    });
    try {
      await decideHeldSend(send.id, go);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      console.warn({
        operation: "outside_send_press_failed",
        heldId: send.id,
        send: go,
        error: text,
      });
      setError({ id: send.id, text });
    } finally {
      setBusy(null);
      refreshHeldSends();
    }
  }

  const kinds: string[] = [];
  for (const r of shown.recipients)
    if (!kinds.includes(r.kind)) kinds.push(r.kind);

  return (
    <div
      className="pv-approve"
      data-testid="approval-card"
      role="group"
      aria-label="Waiting for your approval"
    >
      <div className="pv-approve-head">
        <span className="pv-approve-kicker">
          <ShieldAlert aria-hidden="true" /> Waiting for your approval
        </span>
        {count > 1 && <span className="pv-approve-count">1 of {count}</span>}
      </div>
      {replaced && (
        <div className="pv-approve-replaced">
          A different send — the one before it is gone
        </div>
      )}
      <div className="pv-approve-what">{shown.what}</div>
      <dl className="pv-approve-fields">
        {shown.from !== undefined && (
          <div className="pv-approve-row">
            <dt>From</dt>
            <dd>{shown.from}</dd>
          </div>
        )}
        {kinds.map((kind) => (
          <div className="pv-approve-row" key={`k:${kind}`}>
            <dt>{kind}</dt>
            <dd className="pv-approve-people">
              {shown.recipients
                .filter((r) => r.kind === kind)
                .map((r, i) => (
                  <span
                    key={i}
                    className="pv-approve-person"
                    data-outside={r.outside ? "true" : undefined}
                  >
                    {r.address}
                    {r.outside && (
                      <span className="pv-approve-outside">outside</span>
                    )}
                  </span>
                ))}
            </dd>
          </div>
        ))}
        {shown.parts.map((p, i) => (
          <div
            className="pv-approve-row"
            key={`p:${i}`}
            data-long={
              p.text.length > 80 || p.text.includes("\n") ? "true" : undefined
            }
          >
            <dt>{p.label}</dt>
            <dd className="pv-approve-text">{p.text}</dd>
          </div>
        ))}
        {(shown.files.length > 0 || (shown.otherFiles?.length ?? 0) > 0) && (
          <div className="pv-approve-row">
            <dt>Files</dt>
            <dd className="pv-approve-files">
              {shown.files.map((f) => (
                <button
                  key={f.slot}
                  type="button"
                  className="pv-approve-file"
                  onClick={() =>
                    onOpenFile?.(heldFileUrl(send.id, f.slot, f.name), f.name)
                  }
                  title="Open the file"
                >
                  <FileText aria-hidden="true" />
                  <span>{f.name}</span>
                  <span className="pv-approve-size">{size(f.size)}</span>
                </button>
              ))}
              {(shown.otherFiles ?? []).map((f, i) => (
                <span
                  key={`o:${i}`}
                  className="pv-approve-file"
                  data-static="true"
                >
                  <FileText aria-hidden="true" />
                  <span>{f.name}</span>
                </span>
              ))}
            </dd>
          </div>
        )}
      </dl>
      {error?.id === send.id && (
        <div className="pv-approve-error" role="alert">
          {error.text}
        </div>
      )}
      <div className="pv-approve-foot">
        <KitButton
          variant="plain"
          size="sm"
          disabled={sending || !armed}
          onClick={() => void press(false)}
          data-testid="approval-dont-send"
        >
          Don't send
        </KitButton>
        <KitButton
          variant="primary"
          size="sm"
          busy={sending && busy?.send !== false}
          disabled={sending || !armed}
          onClick={() => void press(true)}
          data-testid="approval-send"
        >
          {sending ? "Sending" : "Send"}
        </KitButton>
      </div>
    </div>
  );
}
