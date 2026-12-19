/**
 * agent-services/accounts/status.ts — what Admin → Services shows for a
 * connected-account service: its provider app (set or not, never the
 * values), each person's level and connection. Never a token or secret.
 */

import { inArray } from "drizzle-orm";
import { getDb } from "../../database/db/index.js";
import { hosts, users } from "../../database/db/schema.js";
import type { ServiceDefinition } from "../engine/types.js";
import type { InstanceKeyStore } from "../admin/key-store.js";
import { APP_ID_KEY, APP_SECRET_KEY, getProvider, providerKeyService } from "./providers.js";
import { currentAppId, personState, returnAddress, type PersonState } from "./connections.js";
import * as store from "./store.js";

export const APP_KEY_LABELS: Record<string, { label: string; description: string }> = {
  [APP_ID_KEY]: { label: "App ID", description: "The app's Client ID, from the provider's developer console" },
  [APP_SECRET_KEY]: { label: "App secret", description: "The app's Client Secret, from the same place" },
};

export interface ProviderAppView {
  name: string;
  title: string;
  setupHint: string;
  /** Paste into the provider's console. Null when the instance has no https address. */
  returnAddress: string | null;
  keys: Array<{ name: string; label: string; description: string; isSet: boolean | null; updatedAt: string | null }>;
  /** Cancellations still waiting for the provider to answer. */
  pendingCancels: number;
}

export interface PersonView {
  userId: string;
  username: string;
  /** "none" when not allowed. */
  level: string;
  state: PersonState;
  address: string | null;
  region: string | null;
  connectedAt: string | null;
  lastUsedAt: string | null;
  /** When it was cancelled or found cancelled, for those states. */
  statusAt: string | null;
}

export interface AccountView {
  provider: ProviderAppView;
  levels: Array<{ value: string; label: string; description: string | null }>;
  people: PersonView[];
}

/** The provider app's keys, as missing pieces for the service's state. */
export async function providerAppMissing(def: ServiceDefinition, keyStore: InstanceKeyStore): Promise<string[]> {
  const provider = def.account ? getProvider(def.account.provider) : null;
  if (!provider) return [];
  const missing: string[] = [];
  try {
    const status = await keyStore.status(providerKeyService(provider.name), [APP_ID_KEY, APP_SECRET_KEY]);
    if (status.some((k) => k.isSet === false)) missing.push(`its ${provider.title} app`);
  } catch {
    // The key store's trouble shows on its own line.
  }
  if (!returnAddress().startsWith("https://")) missing.push("the instance's https address (SKYNET_PUBLIC_URL)");
  return missing;
}

/** People with an entry tied by key to any of these machines (host-trust/). */
async function registrantsOf(machineIds: Set<string>): Promise<string[]> {
  if (machineIds.size === 0) return [];
  const ids = [...machineIds].map(Number).filter(Number.isFinite);
  if (ids.length === 0) return [];
  const rows = await getDb().select({ userId: hosts.userId }).from(hosts).where(inArray(hosts.keyMachineId, ids));
  return [...new Set(rows.map((r) => r.userId))];
}

export async function accountView(
  def: ServiceDefinition,
  deps: { keyStore: InstanceKeyStore; enabledMachines(service: string): Promise<Set<string>> },
): Promise<AccountView | null> {
  const spec = def.account;
  const provider = spec ? getProvider(spec.provider) : null;
  if (!spec || !provider) return null;

  const keyService = providerKeyService(provider.name);
  let status: Awaited<ReturnType<InstanceKeyStore["status"]>> = [];
  try {
    status = await deps.keyStore.status(keyService, [APP_ID_KEY, APP_SECRET_KEY]);
  } catch {
    // Unknown: shown as "can't tell".
  }
  const address = returnAddress();
  const app: ProviderAppView = {
    name: provider.name,
    title: provider.title,
    setupHint: provider.setupHint,
    returnAddress: address.startsWith("https://") ? address : null,
    keys: [APP_ID_KEY, APP_SECRET_KEY].map((name) => {
      const s = status.find((k) => k.name === name);
      return { name, ...APP_KEY_LABELS[name], isSet: s ? s.isSet : null, updatedAt: s?.updatedAt ?? null };
    }),
    pendingCancels: await store.countPendingRevokes(provider.name),
  };

  // Everyone an agent could act for (registered on a machine the service is
  // on for), plus anyone who still has a level or a connection.
  const levels = await store.listLevels(def.name);
  const conns = new Map((await store.listConnections({ service: def.name })).map((c) => [c.userId, c]));
  const ids = new Set([...(await registrantsOf(await deps.enabledMachines(def.name))), ...levels.keys(), ...conns.keys()]);
  const named =
    ids.size === 0
      ? []
      : await getDb().select({ id: users.id, username: users.username }).from(users).where(inArray(users.id, [...ids]));
  const appId = await currentAppId(provider.name);
  const people: PersonView[] = named
    .map((u) => {
      const level = levels.get(u.id)?.level ?? null;
      const conn = conns.get(u.id) ?? null;
      return {
        userId: u.id,
        username: u.username,
        level: level ?? "none",
        state: personState(spec, level, conn, appId),
        address: conn?.address ?? null,
        region: conn?.region ?? null,
        connectedAt: conn?.connectedAt ?? null,
        lastUsedAt: conn?.lastUsedAt ?? null,
        statusAt: conn && conn.status !== "connected" ? conn.statusAt : null,
      };
    })
    .sort((a, b) => a.username.localeCompare(b.username));

  return {
    provider: app,
    levels: spec.levels.map((l) => ({ value: l.value, label: l.label, description: l.description ?? null })),
    people,
  };
}
