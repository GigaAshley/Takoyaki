import { authApi, handleApiError } from "@/main-axios";

// ============================================================================
// RELAY ISOLATION — the admin panel's Relay section
// ============================================================================
// Mirrors RelayOverview in src/backend/relay-isolation/admin.ts.

export interface RelayStatus {
  inEffect: boolean;
  confirmedAt: number | null;
  lastError: string | null;
  failingSince: number | null;
}

export interface RelayMachine {
  machineId: string;
  name: string;
  address: string;
  local: boolean;
}

export interface RelayAgent {
  mxid: string;
  name: string;
  machineId: string;
  machineName: string;
}

export type RelayOpeningEnd =
  | { type: "machine"; machineId: string; name: string; address: string | null; gone: boolean }
  | { type: "agent"; mxid: string; name: string; machineName: string | null; gone: boolean };

export type RelayOpeningKind = "machine-machine" | "agent-agent" | "agent-machine";

export interface RelayOpening {
  id: number;
  kind: RelayOpeningKind;
  ends: [RelayOpeningEnd, RelayOpeningEnd];
  gone: boolean;
  openedBy: string | null;
  openedAt: string;
}

export interface RelayOverview {
  status: RelayStatus | null;
  allMachines: { id: number; openedBy: string | null; openedAt: string } | null;
  openings: RelayOpening[];
  machines: RelayMachine[];
  agents: RelayAgent[];
  takoyakiMachine: RelayMachine | null;
  /** The most different agents one agent may reach in an hour. */
  reachLimit: number;
}


export type NewRelayOpening =
  | { kind: "all" }
  | { kind: "machine-machine"; a: string; b: string }
  | { kind: "agent-agent"; a: string; b: string }
  | { kind: "agent-machine"; agent: string; machine: string };

export async function getRelayOverview(): Promise<RelayOverview> {
  try {
    const response = await authApi.get("/relay-isolation/overview");
    return response.data;
  } catch (error) {
    handleApiError(error, "load relay openings");
  }
}

export async function addRelayOpening(opening: NewRelayOpening): Promise<void> {
  try {
    await authApi.post("/relay-isolation/openings", opening);
  } catch (error) {
    handleApiError(error, "add relay opening");
  }
}

export async function removeRelayOpening(id: number): Promise<void> {
  try {
    await authApi.delete(`/relay-isolation/openings/${id}`);
  } catch (error) {
    handleApiError(error, "remove relay opening");
  }
}

export async function setRelayReachLimit(limit: number): Promise<void> {
  try {
    await authApi.put("/relay-isolation/reach-limit", { limit });
  } catch (error) {
    handleApiError(error, "set the relay reach limit");
  }
}
