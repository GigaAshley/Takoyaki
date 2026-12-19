// FrozenRoomNotice — a frozen relay room's line, in the compose box's place
// (relay isolation): some members can't reach each other, so nobody can post.
// Same card as the archived strip. Leaving still works from the room's menu.

import { Snowflake } from "lucide-react";

import { clashSentence, type Clash } from "@/lib/relay-frozen";

export function FrozenRoomNotice({ clashes }: { clashes: readonly Clash[] }) {
  return (
    <div className="pv-archived-strip pv-frozen-strip" data-testid="frozen-room-notice" role="status">
      <span className="pv-archived-strip-mark">
        <Snowflake className="size-4" aria-hidden="true" />
        Frozen
      </span>
      <span className="pv-archived-strip-text" data-testid="frozen-room-notice-text">
        {clashSentence(clashes)} Its history is still here. It comes back by itself when an admin
        opens a connection or restores access, or when someone leaves and that removes the clash.
      </span>
    </div>
  );
}
