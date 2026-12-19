import { authApi, handleApiError } from "@/main-axios";

// ============================================================================
// HOST TRUST — the admin panel's Machine keys section
// ============================================================================
// Mirrors MachineView in src/backend/host-trust/routes.ts.

export interface MachineKeyEntry {
  id: number;
  name: string;
  address: string;
  owner: string;
}

export interface MachineKeyView {
  machineId: string;
  name: string;
  keyType: string;
  fingerprint: string;
  firstSeenAt: string;
  lastSeenAt: string | null;
  entries: MachineKeyEntry[];
  addresses: string[];
  /** Cut off by an admin: its agents reach neither the relay nor services. */
  cutOff: null | { at: string; by: string | null };
  /** Its agents' door to the app (times in ms); null when it gets none: no agents, cut off, or a key waiting. */
  door: null | { state: "open"; since: number } | { state: "closed"; trouble: string | null; troubleAt: number | null; nextTryAt: number | null };
  pending: null | {
    keyType: string;
    /** Sent back on accept or keep, so only the key the admin was shown is acted on. */
    keyHex: string;
    fingerprint: string;
    since: string;
    entryIds: number[];
    /** Another machine already known by this key: accepting makes the two one. */
    mergesWith: string | null;
  };
}

export async function getMachineKeys(): Promise<MachineKeyView[]> {
  try {
    const response = await authApi.get("/host-trust/machines");
    return response.data.machines;
  } catch (error) {
    handleApiError(error, "load machine keys");
  }
}

export async function acceptMachineKey(machineId: string, keyHex: string): Promise<void> {
  try {
    await authApi.post(`/host-trust/machines/${encodeURIComponent(machineId)}/accept`, { keyHex });
  } catch (error) {
    handleApiError(error, "accept the new key");
  }
}

export async function keepMachineKey(machineId: string, keyHex: string): Promise<void> {
  try {
    await authApi.post(`/host-trust/machines/${encodeURIComponent(machineId)}/keep`, { keyHex });
  } catch (error) {
    handleApiError(error, "keep the remembered key");
  }
}

export async function cutOffMachine(machineId: string): Promise<void> {
  try {
    await authApi.post(`/host-trust/machines/${encodeURIComponent(machineId)}/cut-off`);
  } catch (error) {
    handleApiError(error, "cut the machine off");
  }
}

export async function reconnectMachine(machineId: string): Promise<void> {
  try {
    await authApi.post(`/host-trust/machines/${encodeURIComponent(machineId)}/reconnect`);
  } catch (error) {
    handleApiError(error, "reconnect the machine");
  }
}
