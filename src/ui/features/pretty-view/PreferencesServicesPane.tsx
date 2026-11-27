/**
 * PreferencesServicesPane — services that act on the person's own account at
 * an outside provider (connected accounts), each at the level an admin set.
 *
 * Only mounted when the person has been given a level somewhere —
 * PreferencesModal hides the entry otherwise. Connect goes through "confirm
 * it's you", then to the provider's own approval page, which asks only for
 * what the level needs; the provider sends the person back to a page saying
 * whether it worked. Disconnect cancels the connection at the provider.
 * Nobody here sees or types a key.
 */

import { useState } from "react";
import { disconnectService, startConnect, type MyService } from "@/api/user-services-api";
import { KitBanner, KitButton, KitSettingsGroup, KitSettingsRow, kitConfirm } from "@/components/kit";

function stateLine(s: MyService): string {
  if (!s.ready) return `${s.levelLabel} · not set up yet; an admin is finishing it`;
  switch (s.state) {
    case "connected":
      return `${s.levelLabel} · connected${s.address ? ` as ${s.address}` : ""}`;
    case "reconnect_for_more":
      return `Allowed: ${s.levelLabel}. Reconnect so your agents can do it; until then they keep the access you approved before.`;
    case "needs_reconnect":
      return `${s.levelLabel} · reconnect to keep using it`;
    case "revoked":
      return `${s.levelLabel} · the connection was cancelled at ${s.providerTitle}`;
    default:
      return `${s.levelLabel} · not connected`;
  }
}

export interface PreferencesServicesPaneProps {
  services: MyService[];
  /** Re-read the list (after a disconnect). */
  onChanged: () => Promise<void>;
}

export function PreferencesServicesPane({ services, onChanged }: PreferencesServicesPaneProps) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const connect = async (s: MyService) => {
    setError(null);
    setBusy(s.service);
    try {
      // Leaves the app for the provider's approval page.
      window.location.assign(await startConnect(s.service));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't start connecting.");
      setBusy(null);
    }
  };

  const disconnect = async (s: MyService) => {
    const ok = await kitConfirm({
      title: `Disconnect ${s.title}?`,
      body: `Your agents will no longer be able to use your ${s.providerTitle} account through it. You can connect again later.`,
      confirmLabel: "Disconnect",
      destructive: true,
    });
    if (!ok) return;
    setError(null);
    setBusy(s.service);
    try {
      await disconnectService(s.service);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't disconnect.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div data-testid="preferences-services-pane" className="flex flex-col gap-4">
      {error && (
        <KitBanner tone="danger" data-testid="preferences-services-error">
          {error}
        </KitBanner>
      )}
      <KitSettingsGroup footer="An admin decides what your agents may do with each one. Connecting asks you to approve exactly that, on the provider's own site.">
        {services.map((s) => {
          const connected = s.state === "connected" || s.state === "reconnect_for_more";
          const needsConnect = s.state !== "connected";
          return (
            <KitSettingsRow
              key={s.service}
              label={s.title}
              description={stateLine(s)}
              data-testid={`preferences-service-${s.service}`}
              control={
                <span className="flex items-center gap-2">
                  {needsConnect && (
                    <KitButton
                      size="sm"
                      variant="primary"
                      disabled={!s.ready || busy !== null}
                      busy={busy === s.service}
                      data-testid={`preferences-service-connect-${s.service}`}
                      onClick={() => void connect(s)}
                    >
                      {s.state === "not_connected" ? "Connect" : "Reconnect"}
                    </KitButton>
                  )}
                  {connected && (
                    <KitButton
                      size="sm"
                      variant="danger-quiet"
                      disabled={busy !== null}
                      data-testid={`preferences-service-disconnect-${s.service}`}
                      onClick={() => void disconnect(s)}
                    >
                      Disconnect
                    </KitButton>
                  )}
                </span>
              }
            />
          );
        })}
      </KitSettingsGroup>
    </div>
  );
}
