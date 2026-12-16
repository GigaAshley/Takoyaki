/**
 * PreferencesServicesPane — services that act on the person's own account at
 * an outside provider (connected accounts), each at the level an admin set.
 *
 * Only mounted when the person has been given a level somewhere —
 * PreferencesModal hides the entry otherwise. Connect goes through "confirm
 * it's you" here, then opens the provider's own approval page in a new tab
 * (so the app and its conversations stay put), which asks only for what the
 * level needs; the provider sends the person back to a page saying whether
 * it worked, which tells this tab to refresh the list. Disconnect cancels
 * the connection at the provider.
 * Nobody here sees or types a key.
 */

import { useEffect, useState } from "react";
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
  /** An approval the browser wouldn't open by itself: the person opens it with a click. */
  const [blocked, setBlocked] = useState<{ title: string; url: string } | null>(null);
  /** An approval is open in another tab: refresh the list when the person comes back. */
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    // The approval tab's last page says when it's done.
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel("takoyaki-services");
      channel.onmessage = (e) => {
        if ((e.data as { type?: unknown } | null)?.type === "services-changed") {
          setWaiting(false);
          void onChanged();
        }
      };
    } catch {
      // No BroadcastChannel: coming back to the tab refreshes instead.
    }
    return () => channel?.close();
  }, [onChanged]);

  useEffect(() => {
    if (!waiting) return;
    const back = () => {
      if (document.visibilityState === "visible") void onChanged();
    };
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, [waiting, onChanged]);

  const connect = async (s: MyService) => {
    setError(null);
    setBlocked(null);
    setBusy(s.service);
    try {
      const url = await startConnect(s.service);
      // A new tab, so this one and its conversations stay as they are.
      const tab = window.open(url, "_blank");
      if (tab) {
        tab.opener = null;
        setWaiting(true);
      } else {
        setBlocked({ title: s.title, url });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't start connecting.");
    } finally {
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
      {blocked && (
        <KitBanner tone="info" data-testid="preferences-services-continue">
          Your browser didn't open a new tab.{" "}
          <a
            href={blocked.url}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-[550]"
            onClick={() => {
              setBlocked(null);
              setWaiting(true);
            }}
          >
            Continue to approve {blocked.title}
          </a>
        </KitBanner>
      )}
      <KitSettingsGroup footer="An admin decides what your agents may do with each one. Connecting opens the provider's own site in a new tab, where you approve exactly that.">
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
