/**
 * Admin → Services, for a service that acts on people's own accounts
 * (connected accounts): the provider app, entered once and shared by every
 * service using that provider, and each person's level and connection.
 *
 * People connect themselves in Preferences → Services; nobody here ever
 * sees a token. Lowering someone to a level that needs fewer of the
 * provider's permissions, or to "Not allowed", cancels their connection at
 * the provider at once.
 * Backing routes: src/backend/agent-services/accounts/routes.ts.
 */

import { useState } from "react";
import {
  DisconnectsPeopleError,
  removeProviderKey,
  setPersonLevel,
  setProviderKey,
  type AccountPersonState,
  type ServiceAccount,
} from "@/api/agent-services-admin-api";
import { KitButton, KitSelect, KitSettingsGroup, KitSettingsRow, kitConfirm } from "@/components/kit";
import { relativeAdminTime } from "./admin-ui";
import { ServiceKeyRow } from "./ServiceKeyRow";

function personLine(
  p: ServiceAccount["people"][number],
  providerTitle: string,
  now: number,
): string | undefined {
  const used = p.lastUsedAt ? ` · last used ${relativeAdminTime(p.lastUsedAt, now)}` : "";
  const words: Record<AccountPersonState, string> = {
    connected: `Connected${p.address ? ` · ${p.address}` : ""}${used}`,
    reconnect_for_more: `Connected at a lower level${p.address ? ` · ${p.address}` : ""} · needs to reconnect for more`,
    needs_reconnect: "Needs to reconnect",
    revoked: `Cancelled at ${providerTitle}${p.statusAt ? ` ${relativeAdminTime(p.statusAt, now)}` : ""}`,
    not_connected: p.level === "none" ? "" : "Not connected yet",
  };
  return words[p.state] || undefined;
}

function CopyButton({ text, testId }: { text: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <KitButton
      size="sm"
      variant="plain"
      data-testid={testId}
      onClick={() =>
        void navigator.clipboard?.writeText(text).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          },
          () => {},
        )
      }
    >
      {copied ? "Copied" : "Copy"}
    </KitButton>
  );
}

export function ServiceAccountSections({
  service,
  serviceTitle,
  account,
  act,
  reload,
}: {
  service: string;
  serviceTitle: string;
  account: ServiceAccount;
  /** Run a change, then reload; a failure shows above the page. */
  act: (fn: () => Promise<void>, what: string) => Promise<void>;
  reload: () => Promise<void>;
}) {
  const { provider } = account;
  const now = Date.now();

  const saveAppKey = async (name: string, value: string) => {
    try {
      await setProviderKey(provider.name, name, value);
    } catch (err) {
      if (!(err instanceof DisconnectsPeopleError)) throw err;
      const ok = await kitConfirm({
        title: `Use a different ${provider.title} app?`,
        body: `${err.message} Their connections are cancelled at ${provider.title}.`,
        confirmLabel: "Use this app",
        destructive: true,
      });
      if (!ok) throw new Error("Not changed.");
      await setProviderKey(provider.name, name, value, true);
    }
    await reload();
  };

  const changeLevel = async (p: ServiceAccount["people"][number], level: string) => {
    if (level === "none" && (p.state === "connected" || p.state === "reconnect_for_more")) {
      const ok = await kitConfirm({
        title: `Stop ${p.username} using ${serviceTitle}?`,
        body: `Their connection is cancelled at ${provider.title}, and their agents can no longer use it.`,
        confirmLabel: "Not allowed",
        destructive: true,
      });
      if (!ok) return;
    }
    await act(() => setPersonLevel(service, p.userId, level), "set the level");
  };

  return (
    <>
      <KitSettingsGroup
        title={`${provider.title} app`}
        footer={`Entered once and shared by every ${provider.title} service. Saved details can't be viewed, only replaced or removed.`}
        data-testid="admin-service-provider-app"
      >
        <div className="flex flex-col gap-2 px-3.5 py-2.5 border-b border-[var(--k-hair)]">
          <span className="text-[12.5px] leading-[1.45] text-[var(--k-t2)]">{provider.setupHint}</span>
          {provider.returnAddress ? (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[12.5px] text-[var(--k-t3)]">Return address</span>
              <code
                className="text-[12.5px] font-mono text-[var(--k-t1)] break-all"
                data-testid="admin-service-return-address"
              >
                {provider.returnAddress}
              </code>
              <CopyButton text={provider.returnAddress} testId="admin-service-return-address-copy" />
            </div>
          ) : (
            <span className="text-[12.5px] text-[var(--k-warn)]">
              This instance has no https address set (SKYNET_PUBLIC_URL), so there's no return address yet.
            </span>
          )}
          {provider.pendingCancels > 0 && (
            <span className="text-[12.5px] text-[var(--k-warn)]" data-testid="admin-service-pending-cancels">
              {provider.pendingCancels} cancelled {provider.pendingCancels === 1 ? "connection is" : "connections are"} still
              waiting for {provider.title} to confirm; retried every few minutes.
            </span>
          )}
        </div>
        <div className="flex flex-col px-3.5">
          {provider.keys.map((k) => (
            <ServiceKeyRow
              key={k.name}
              id={`provider-${provider.name}-${k.name}`}
              label={k.label}
              description={k.description}
              isSet={k.isSet}
              updatedAt={k.updatedAt}
              removeBody={`Every ${provider.title} service stops working until it's entered again.`}
              onSave={(value) => saveAppKey(k.name, value)}
              onClear={async () => {
                try {
                  await removeProviderKey(provider.name, k.name);
                } catch (err) {
                  if (!(err instanceof DisconnectsPeopleError)) throw err;
                  // The server's count covers every service on this provider.
                  const ok = await kitConfirm({
                    title: `Disconnect everyone from ${provider.title}?`,
                    body: `${err.message} Their connections are cancelled at ${provider.title}.`,
                    confirmLabel: "Remove",
                    destructive: true,
                  });
                  if (!ok) throw new Error("Not removed.");
                  await removeProviderKey(provider.name, k.name, true);
                }
                await reload();
              }}
            />
          ))}
        </div>
      </KitSettingsGroup>

      <KitSettingsGroup
        title="People"
        footer={`Each person connects their own ${provider.title} account in Preferences → Services, and is only asked for what their level needs. Lowering a level takes effect at once.`}
        data-testid="admin-service-account-people"
      >
        {account.people.length === 0 ? (
          <KitSettingsRow label="Nobody uses a machine this is switched on for yet" />
        ) : (
          account.people.map((p) => (
            <KitSettingsRow
              key={p.userId}
              label={p.username}
              description={personLine(p, provider.title, now)}
              data-testid={`admin-service-person-${p.userId}`}
              control={
                <KitSelect
                  size="sm"
                  aria-label={`${p.username}'s level`}
                  data-testid={`admin-service-person-level-${p.userId}`}
                  value={p.level}
                  onChange={(e) => void changeLevel(p, e.target.value)}
                >
                  <option value="none">Not allowed</option>
                  {account.levels.map((l) => (
                    <option key={l.value} value={l.value}>
                      {l.label}
                    </option>
                  ))}
                </KitSelect>
              }
            />
          ))
        )}
      </KitSettingsGroup>
    </>
  );
}
