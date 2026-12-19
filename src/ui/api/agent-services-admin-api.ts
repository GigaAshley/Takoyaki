/**
 * Admin → Services — frontend client.
 *
 * Backing routes: src/backend/agent-services/admin/routes.ts. Admin-only.
 * Write-only: the API says whether a key is set and when, never its value.
 */

import axios from "axios";
import { authApi, handleApiError } from "@/main-axios";

export type ServiceState = "not_set_up" | "ready" | "failing";

export interface KeyStoreInfo {
  kind: "database" | "parameter_store";
  /** e.g. "the database", "AWS Parameter Store under /takoyaki/t1000". */
  label: string;
  /** Set when the store can't be used at all (half set up). */
  problem: string | null;
  /** ISO time AWS stopped answering; last-read keys are in use meanwhile. */
  unreachableSince: string | null;
}

export interface ServiceSummary {
  name: string;
  title: string;
  description: string;
  state: ServiceState;
  /** What's missing while not set up (labels). */
  missing: string[];
  /** Why the key store couldn't say which keys are set, when it couldn't. */
  keyProblem: string | null;
  lastUsedAt: string | null;
  machinesOn: number;
  machinesTotal: number;
  /** Named connections (e.g. databases) whose latest use failed. */
  failingConnections: string[];
}

/** One named connection (e.g. a database), never its value. */
export interface ServiceConnection {
  id: number;
  name: string;
  note: string | null;
  /** Null when the key store can't tell right now. */
  isSet: boolean | null;
  /** Hosts (machine ids) it's ticked for. */
  machineIds: string[];
  state: "working" | "failing" | "unused";
  lastFault: { at: string; code: string | null } | null;
  lastUsedAt: string | null;
}

export interface ServiceConnections {
  /** One of them, e.g. "database". */
  noun: string;
  /** The list, e.g. "Databases". */
  label: string;
  description: string;
  /** The connection itself, e.g. "Connection string". */
  valueLabel: string;
  valueDescription: string;
  items: ServiceConnection[];
}

export interface ServiceKey {
  name: string;
  label: string;
  description: string;
  /** Needed with the current settings. */
  needed: boolean;
  /** Null when the key store can't tell right now. */
  isSet: boolean | null;
  updatedAt: string | null;
}

export interface ServiceSetting {
  name: string;
  label: string;
  description: string;
  options: Array<{ value: string; label: string }>;
  /** Set for a setting the admin types instead of picking. */
  text: { placeholder: string | null } | null;
  required: boolean;
  value: string;
}

export interface ServiceMachine {
  machineId: string;
  name: string;
  enabled: boolean;
}

/** A machine's credential for calling services (never its value). */
export interface MachineCredential {
  machineId: string;
  name: string;
  /** "pending" until the backend first issues one, within a minute of the machine appearing. */
  state: "active" | "revoked" | "pending";
  /** When the current credential was issued; it's replaced daily. */
  issuedAt: string | null;
  revokedAt: string | null;
  /** Username of the admin who revoked it, when known. */
  revokedBy: string | null;
}

export interface ServiceDetail extends ServiceSummary {
  keys: ServiceKey[];
  settings: ServiceSetting[];
  machines: ServiceMachine[];
  lastFault: { at: string; code: string | null } | null;
  usage: {
    sinceAt: string;
    requests: number;
    failed: number;
    /** Sends held for the person's approval, and what they decided (absent from older servers). */
    approvals?: { held: number; sent: number; notSent: number };
    byMachine: Array<{ machineId: string; name: string; requests: number; failed: number; lastAt: string }>;
    recentErrors: Array<{ at: string; machineId: string; name: string; code: string | null; fault: boolean }>;
  };
  personKeys: null | {
    keys: Array<{ name: string; label: string; description: string | null; hasFallback: boolean }>;
    people: Array<{ userId: string; username: string; set: Record<string, string | null> }>;
  };
  /** Null unless the service acts on people's own accounts (connected accounts). */
  account: ServiceAccount | null;
  /** Null unless the service has named connections (e.g. databases). */
  connections: ServiceConnections | null;
}

/** Where a person stands with a connected-account service. */
export type AccountPersonState = "not_connected" | "connected" | "needs_reconnect" | "reconnect_for_more" | "revoked";

export interface ServiceAccount {
  provider: {
    name: string;
    title: string;
    setupHint: string;
    /** Paste into the provider's console. Null without an https address. */
    returnAddress: string | null;
    keys: Array<{ name: string; label: string; description: string; isSet: boolean | null; updatedAt: string | null }>;
    pendingCancels: number;
  };
  levels: Array<{ value: string; label: string; description: string | null }>;
  people: Array<{
    userId: string;
    username: string;
    /** "none" = not allowed. */
    level: string;
    state: AccountPersonState;
    address: string | null;
    region: string | null;
    connectedAt: string | null;
    lastUsedAt: string | null;
    statusAt: string | null;
  }>;
}

const BASE = "/users/admin/services";
const enc = encodeURIComponent;

export async function listAgentServices(): Promise<{
  keyStore: KeyStoreInfo;
  services: ServiceSummary[];
  machines: MachineCredential[];
}> {
  try {
    return (await authApi.get(BASE)).data;
  } catch (error) {
    handleApiError(error, "list services");
  }
}

export async function getAgentService(name: string): Promise<{ keyStore: KeyStoreInfo; service: ServiceDetail }> {
  try {
    return (await authApi.get(`${BASE}/${enc(name)}`)).data;
  } catch (error) {
    handleApiError(error, "load service");
  }
}

/**
 * A key change the key store couldn't make (AWS refused it, or couldn't be
 * reached) comes back as 424/503 with a message saying what to fix. The
 * shared handler would turn that into a generic server error, so it's kept.
 */
function keyStoreError(error: unknown, operation: string): never {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    const message = (error.response?.data as { error?: unknown } | undefined)?.error;
    if ((status === 424 || status === 503) && typeof message === "string" && message) throw new Error(message);
  }
  handleApiError(error, operation);
}

export async function setServiceKey(service: string, key: string, value: string): Promise<void> {
  try {
    await authApi.put(`${BASE}/${enc(service)}/keys/${enc(key)}`, { value });
  } catch (error) {
    keyStoreError(error, "save key");
  }
}

export async function removeServiceKey(service: string, key: string): Promise<void> {
  try {
    await authApi.delete(`${BASE}/${enc(service)}/keys/${enc(key)}`);
  } catch (error) {
    keyStoreError(error, "remove key");
  }
}

/** "" puts the setting back to its default (or unset). */
export async function setServiceSetting(service: string, setting: string, value: string): Promise<void> {
  try {
    await authApi.put(`${BASE}/${enc(service)}/settings/${enc(setting)}`, { value });
  } catch (error) {
    handleApiError(error, "save setting");
  }
}

/** A refusal the admin can act on (a clashing name, an AWS problem) keeps the server's words. */
function connectionError(error: unknown, operation: string): never {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    const message = (error.response?.data as { error?: unknown } | undefined)?.error;
    if ((status === 400 || status === 404) && typeof message === "string" && message) throw new Error(message);
  }
  keyStoreError(error, operation);
}

export async function addServiceConnection(service: string, c: { name: string; note: string; value: string }): Promise<void> {
  try {
    await authApi.post(`${BASE}/${enc(service)}/connections`, c);
  } catch (error) {
    connectionError(error, "add it");
  }
}

/** Only the fields given change; the value is replaced, never shown. */
export async function updateServiceConnection(
  service: string,
  id: number,
  change: { name?: string; note?: string; value?: string },
): Promise<void> {
  try {
    await authApi.patch(`${BASE}/${enc(service)}/connections/${id}`, change);
  } catch (error) {
    connectionError(error, "save it");
  }
}

export async function removeServiceConnection(service: string, id: number): Promise<void> {
  try {
    await authApi.delete(`${BASE}/${enc(service)}/connections/${id}`);
  } catch (error) {
    connectionError(error, "remove it");
  }
}

export async function setServiceConnectionMachine(service: string, id: number, machineId: string, on: boolean): Promise<void> {
  try {
    await authApi.put(`${BASE}/${enc(service)}/connections/${id}/machines/${enc(machineId)}`, { on });
  } catch (error) {
    handleApiError(error, "change the host");
  }
}

export async function setServiceMachine(service: string, machineId: string, enabled: boolean): Promise<void> {
  try {
    await authApi.put(`${BASE}/${enc(service)}/machines/${enc(machineId)}`, { enabled });
  } catch (error) {
    handleApiError(error, "switch host");
  }
}

export async function setPersonKey(service: string, userId: string, key: string, value: string): Promise<void> {
  try {
    await authApi.put(`${BASE}/${enc(service)}/people/${enc(userId)}/keys/${enc(key)}`, { value });
  } catch (error) {
    handleApiError(error, "save person's key");
  }
}

export async function removePersonKey(service: string, userId: string, key: string): Promise<void> {
  try {
    await authApi.delete(`${BASE}/${enc(service)}/people/${enc(userId)}/keys/${enc(key)}`);
  } catch (error) {
    handleApiError(error, "remove person's key");
  }
}

/** Cut a machine off from every service until an admin issues it a new credential. */
export async function revokeMachineCredential(machineId: string): Promise<void> {
  try {
    await authApi.post(`/users/admin/service-machines/${enc(machineId)}/revoke`);
  } catch (error) {
    handleApiError(error, "revoke host");
  }
}

/** Give a machine a fresh credential, lifting a revoke. Asks the admin to confirm it's them. */
export async function issueMachineCredential(machineId: string): Promise<void> {
  try {
    await authApi.post(`/users/admin/service-machines/${enc(machineId)}/issue`);
  } catch (error) {
    handleApiError(error, "issue host credential");
  }
}

/** Thrown when a new app ID would disconnect people; save again with confirm. */
export class DisconnectsPeopleError extends Error {
  constructor(message: string, public count: number) {
    super(message);
    this.name = "DisconnectsPeopleError";
  }
}

/** The provider app's ID or secret (shared by every service using that provider). */
export async function setProviderKey(provider: string, key: string, value: string, confirm = false): Promise<void> {
  try {
    await authApi.put(`${BASE}/providers/${enc(provider)}/keys/${enc(key)}`, { value, confirm });
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 409) {
      const data = error.response.data as { code?: string; error?: string; count?: number } | undefined;
      if (data?.code === "DISCONNECTS") throw new DisconnectsPeopleError(data.error ?? "This disconnects people.", data.count ?? 0);
    }
    keyStoreError(error, "save the app's details");
  }
}

/**
 * Removing either detail cancels everyone's connections: without `confirm`
 * the server answers DisconnectsPeopleError with how many, when any.
 */
export async function removeProviderKey(provider: string, key: string, confirm = false): Promise<void> {
  try {
    await authApi.delete(`${BASE}/providers/${enc(provider)}/keys/${enc(key)}${confirm ? "?confirm=true" : ""}`);
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 409) {
      const data = error.response.data as { code?: string; error?: string; count?: number } | undefined;
      if (data?.code === "DISCONNECTS") throw new DisconnectsPeopleError(data.error ?? "This disconnects people.", data.count ?? 0);
    }
    keyStoreError(error, "remove the app's details");
  }
}

/** "none" = not allowed. */
export async function setPersonLevel(service: string, userId: string, level: string): Promise<void> {
  try {
    await authApi.put(`${BASE}/${enc(service)}/people/${enc(userId)}/level`, { level });
  } catch (error) {
    handleApiError(error, "set the person's level");
  }
}
