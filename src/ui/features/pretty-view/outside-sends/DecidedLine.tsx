// The line a decided send leaves among the conversation's messages, written
// by the app from what the person did, never by the agent: "You sent: …",
// "You didn't send: …". Look: approval.css.
import { memo } from "react";
import { Send, Ban, TriangleAlert } from "lucide-react";
import type { HeldState } from "@/api/outside-sends-api";
import "./approval.css";

export const DecidedLine = memo(function DecidedLine({
  state,
  summary,
  ts,
}: {
  state: HeldState;
  summary: string;
  ts: number;
}) {
  const Icon =
    state === "sent" ? Send : state === "not_sent" ? Ban : TriangleAlert;
  return (
    <div
      className="pv-decided"
      data-testid="decided-line"
      data-state={state}
      title={new Date(ts).toLocaleString()}
    >
      <span className="pv-decided-rule" aria-hidden="true" />
      <span className="pv-decided-label">
        <Icon aria-hidden="true" />
        {summary}
      </span>
      <span className="pv-decided-rule" aria-hidden="true" />
    </div>
  );
});
