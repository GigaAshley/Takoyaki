/**
 * PersonNameGroup — the Name row on the account card and on an admin's user
 * page: edit in place, Save appears once it's changed. A name can be changed
 * but not cleared, so an empty box is refused before anything is sent. An
 * account without a name yet starts with an empty box.
 */

import { useEffect, useState } from "react";
import { MAX_PERSON_NAME_LENGTH, normalizePersonName } from "@/api/user-name-api";
import { KitButton, KitInput, KitSettingsGroup, KitSettingsRow } from "@/components/kit";

export interface PersonNameGroupProps {
  /** The saved name; null = none yet. */
  displayName: string | null;
  /** Saves the name; resolves to it as saved. */
  onSave: (name: string) => Promise<string>;
  /** Called with the saved name. */
  onSaved?: (name: string) => void;
  /** The group's line when there's nothing else to say. */
  hint: string;
  testIdPrefix: string;
  className?: string;
}

export function PersonNameGroup({
  displayName,
  onSave,
  onSaved,
  hint,
  testIdPrefix,
  className,
}: PersonNameGroupProps): JSX.Element {
  const [draft, setDraft] = useState(displayName ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // A name changed elsewhere (another device, the admin) shows here.
  useEffect(() => {
    setDraft(displayName ?? "");
  }, [displayName]);

  const normalized = normalizePersonName(draft);
  const isDirty = normalized !== (displayName ?? "");
  const inputId = `${testIdPrefix}-input`;

  const handleSave = async () => {
    if (!isDirty || saving) return;
    setSaved(false);
    if (!normalized) {
      setError("A name is needed — change it, but don't leave it empty.");
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const name = await onSave(normalized);
      setDraft(name);
      setSaved(true);
      onSaved?.(name);
    } catch (err) {
      console.warn("[person-name] couldn't save the name", {
        operation: "person_name_save_failed",
        error: err instanceof Error ? err.message : String(err),
      });
      setError(err instanceof Error ? err.message : "Couldn't save the name.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        void handleSave();
      }}
    >
      <KitSettingsGroup
        title="Name"
        footer={
          error ? (
            <span className="k-err" role="alert" data-testid={`${testIdPrefix}-error`}>
              {error}
            </span>
          ) : saved ? (
            <span data-testid={`${testIdPrefix}-saved`} className="text-[var(--k-ok)]">
              ✓ Name saved
            </span>
          ) : (
            hint
          )
        }
      >
        <KitSettingsRow
          label={<label htmlFor={inputId}>Name</label>}
          control={
            <span className="flex items-center gap-2">
              <KitInput
                id={inputId}
                data-testid={inputId}
                autoComplete="name"
                maxLength={MAX_PERSON_NAME_LENGTH}
                value={draft}
                disabled={saving}
                invalid={error !== null}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setError(null);
                  setSaved(false);
                }}
                placeholder="Add a name"
                className="w-[220px] max-sm:w-[160px] text-right"
              />
              {(isDirty || saving) && (
                <KitButton
                  type="submit"
                  variant="primary"
                  size="sm"
                  data-testid={`${testIdPrefix}-save`}
                  disabled={saving}
                  busy={saving}
                >
                  {saving ? "Saving…" : "Save"}
                </KitButton>
              )}
            </span>
          }
        />
      </KitSettingsGroup>
    </form>
  );
}
