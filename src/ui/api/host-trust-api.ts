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
