/**
 * PreferencesConversationsPane — Preferences → Conversations: how
 * conversations look and behave. One switch today: Show prompt-cache timer
 * (off by default, saved to the account so it follows the user across
 * devices). Saves as it changes; a failed save puts the switch back.
 */

import { useEffect, useState, type ReactElement } from "react";
import { KitSettingsGroup, KitSettingsRow, KitSwitch } from "@/components/kit";
import { saveUserPreferences, type UserPreferences } from "@/api/open-tabs-api";

export interface PreferencesConversationsPaneProps {
  userPrefs: UserPreferences;
  onUserPrefsChanged?: (prefs: Partial<UserPreferences>) => void;
}

export function PreferencesConversationsPane({
  userPrefs,
  onUserPrefsChanged,
}: PreferencesConversationsPaneProps): ReactElement {
  const [on, setOn] = useState(userPrefs.promptCacheTimer === true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setOn(userPrefs.promptCacheTimer === true);
  }, [userPrefs.promptCacheTimer]);

  const flip = async (next: boolean) => {
    setOn(next);
    setSaving(true);
    setError(null);
    try {
      await saveUserPreferences({ promptCacheTimer: next });
      onUserPrefsChanged?.({ promptCacheTimer: next });
      console.info(`[prompt-cache-timer] saved on=${next}`);
    } catch (err) {
      setOn(!next);
      setError("Couldn't save — please try again.");
      console.warn(
        `[prompt-cache-timer] save failed on=${next} err=${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="preferences-conversations-pane">
      <KitSettingsGroup
        footer={
          error !== null ? (
            <span className="k-err" role="alert" data-testid="preferences-conversations-error">
              {error}
            </span>
          ) : undefined
        }
      >
        <KitSettingsRow
          label={<label htmlFor="preferences-prompt-cache-timer">Show prompt-cache timer</label>}
          description="The ring around an agent's picture counts down how long its prompt cache stays warm — 12 ticks for the 1-hour cache, 5 for the 5-minute one. Replying while it's warm is faster and cheaper; once it's cold, the agent re-reads the whole conversation."
          control={
            <KitSwitch
              id="preferences-prompt-cache-timer"
              data-testid="preferences-prompt-cache-timer"
              checked={on}
              disabled={saving}
              onCheckedChange={(v) => void flip(v)}
            />
          }
        />
      </KitSettingsGroup>
    </div>
  );
}
