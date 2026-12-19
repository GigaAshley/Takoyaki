/**
 * AdminMachineKeysPane — the admin's path through Machine keys against a fake
 * server: a changed key listed first with both fingerprints and who saw it,
 * accepting it (asks first), keeping the old one, the two-addresses note, and
 * cutting a machine off and reconnecting it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { autoAnswerKitDialogs, __resetKitDialogsForTests } from "@/components/kit";
import type { MachineKeyView } from "@/api/host-trust-api";
import { AdminMachineKeysPane } from "./AdminMachineKeysPane";

const server = vi.hoisted(() => ({
  machines: [] as MachineKeyView[],
  accepted: [] as string[],
  kept: [] as string[],
  cut: [] as string[],
}));

vi.mock("@/api/host-trust-api", () => ({
  getMachineKeys: vi.fn(async () => server.machines),
  acceptMachineKey: vi.fn(async (id: string, keyHex: string) => {
    server.accepted.push(`${id}:${keyHex}`);
    server.machines = server.machines.map((m) =>
      m.machineId === id && m.pending ? { ...m, fingerprint: m.pending.fingerprint, pending: null } : m,
    );
  }),
  keepMachineKey: vi.fn(async (id: string, keyHex: string) => {
    server.kept.push(`${id}:${keyHex}`);
    server.machines = server.machines.map((m) => (m.machineId === id ? { ...m, pending: null } : m));
  }),
  cutOffMachine: vi.fn(async (id: string) => {
    server.cut.push(id);
    server.machines = server.machines.map((m) =>
      m.machineId === id ? { ...m, cutOff: { at: "2026-12-19T12:00:00Z", by: "ann" } } : m,
    );
  }),
  reconnectMachine: vi.fn(async (id: string) => {
    server.cut = server.cut.filter((x) => x !== id);
    server.machines = server.machines.map((m) => (m.machineId === id ? { ...m, cutOff: null } : m));
  }),
}));

function machine(over: Partial<MachineKeyView> & { machineId: string; name: string }): MachineKeyView {
  return {
    keyType: "ssh-ed25519",
    fingerprint: `SHA256:old-${over.machineId}`,
    firstSeenAt: "2026-12-01T00:00:00Z",
    lastSeenAt: null,
    entries: [{ id: Number(over.machineId), name: over.name, address: "10.0.0.1", owner: "ana" }],
    addresses: ["10.0.0.1"],
    cutOff: null,
    door: null,
    pending: null,
    ...over,
  };
}

beforeEach(() => {
  server.accepted = [];
  server.kept = [];
  server.cut = [];
  server.machines = [
    machine({
      machineId: "7",
      name: "ceo-box",
      pending: {
        keyType: "ssh-ed25519",
        keyHex: "aa77",
        fingerprint: "SHA256:new-7",
        since: "2026-12-19T10:00:00Z",
        entryIds: [7],
        mergesWith: null,
      },
    }),
    machine({
      machineId: "9",
      name: "lab",
      addresses: ["100.64.0.9", "192.168.1.9"],
      entries: [
        { id: 9, name: "lab", address: "100.64.0.9", owner: "ana" },
        { id: 12, name: "lab-lan", address: "192.168.1.9", owner: "bob" },
      ],
    }),
  ];
});

afterEach(() => __resetKitDialogsForTests());

describe("AdminMachineKeysPane", () => {
  it("lists a changed key first, with both fingerprints and the entry that saw it", async () => {
    render(<AdminMachineKeysPane />);
    const row = await screen.findByTestId("machine-key-7");
    expect(within(screen.getByTestId("machine-keys-changed")).getByText("ceo-box")).toBeTruthy();
    expect(row.textContent).toContain("Remembered: SHA256:old-7");
    expect(row.textContent).toContain("Now shows: SHA256:new-7");
    expect(row.textContent).toContain("Seen through: ceo-box (ana)");
  });

  it("accepting asks first, then clears the change", async () => {
    render(<AdminMachineKeysPane />);
    let dialogs = autoAnswerKitDialogs({ confirm: false });
    fireEvent.click(await screen.findByTestId("machine-key-accept-7"));
    await waitFor(() => expect(dialogs.calls.length).toBe(1));
    expect(server.accepted).toEqual([]);
    dialogs = autoAnswerKitDialogs({ confirm: true });
    fireEvent.click(screen.getByTestId("machine-key-accept-7"));
    await waitFor(() => expect(server.accepted).toEqual(["7:aa77"]));
    await waitFor(() => expect(screen.queryByTestId("machine-keys-changed")).toBeNull());
    expect(screen.getByTestId("machine-key-7").textContent).toContain("SHA256:new-7");
  });

  it("keeping the old key clears the change without asking", async () => {
    render(<AdminMachineKeysPane />);
    fireEvent.click(await screen.findByTestId("machine-key-keep-7"));
    await waitFor(() => expect(server.kept).toEqual(["7:aa77"]));
    await waitFor(() => expect(screen.queryByTestId("machine-keys-changed")).toBeNull());
  });

  it("warns when accepting would make two machines one, and asks pointedly", async () => {
    server.machines[0] = { ...server.machines[0], pending: { ...server.machines[0].pending!, mergesWith: "9" } };
    render(<AdminMachineKeysPane />);
    const warn = await screen.findByTestId("machine-key-merges-7");
    expect(warn.textContent).toContain("Same key as lab");
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    fireEvent.click(screen.getByTestId("machine-key-accept-7"));
    await waitFor(() => expect(dialogs.calls.length).toBe(1));
    expect(JSON.stringify(dialogs.calls[0])).toContain("Accept and merge");
  });

  it("notes a machine reached at two addresses", async () => {
    render(<AdminMachineKeysPane />);
    const note = await screen.findByTestId("machine-key-two-addresses-9");
    expect(note.textContent).toContain("Reached at 2 addresses");
    expect(note.textContent).toContain("one was copied from the other and needs new keys");
    expect(screen.queryByTestId("machine-key-two-addresses-7")).toBeNull();
  });

  it("cutting a machine off asks first, says so on its row, and reconnect undoes it", async () => {
    render(<AdminMachineKeysPane />);
    let dialogs = autoAnswerKitDialogs({ confirm: false });
    fireEvent.click(await screen.findByTestId("machine-cut-off-button-9"));
    await waitFor(() => expect(dialogs.calls.length).toBe(1));
    expect(JSON.stringify(dialogs.calls[0])).toContain("lose the relay and services");
    expect(server.cut).toEqual([]);
    dialogs = autoAnswerKitDialogs({ confirm: true });
    fireEvent.click(screen.getByTestId("machine-cut-off-button-9"));
    await waitFor(() => expect(server.cut).toEqual(["9"]));
    const note = await screen.findByTestId("machine-cut-off-9");
    expect(note.textContent).toContain("by ann");
    expect(note.textContent).toContain("can't use the relay or services");
    fireEvent.click(screen.getByTestId("machine-reconnect-9"));
    await waitFor(() => expect(server.cut).toEqual([]));
    await waitFor(() => expect(screen.queryByTestId("machine-cut-off-9")).toBeNull());
  });

  it("a machine whose key changed can be cut off from its row too", async () => {
    render(<AdminMachineKeysPane />);
    autoAnswerKitDialogs({ confirm: true });
    fireEvent.click(await screen.findByTestId("machine-cut-off-button-7"));
    await waitFor(() => expect(server.cut).toEqual(["7"]));
    expect(await screen.findByTestId("machine-cut-off-7")).toBeTruthy();
    expect(screen.getByTestId("machine-reconnect-7")).toBeTruthy();
  });

  it("shows whether a machine's agents are connected, and nothing for a machine without agents", async () => {
    server.machines = [
      machine({ machineId: "1", name: "up", door: { state: "open", since: Date.parse("2026-12-19T12:00:00Z") } }),
      machine({
        machineId: "2",
        name: "down",
        door: { state: "closed", trouble: "connect ETIMEDOUT", troubleAt: 1, nextTryAt: Date.parse("2026-12-19T12:05:00Z") },
      }),
      machine({ machineId: "3", name: "no-agents" }),
    ];
    render(<AdminMachineKeysPane />);
    expect((await screen.findByTestId("machine-door-1")).textContent).toContain("Agents connected");
    const down = screen.getByTestId("machine-door-2");
    expect(down.textContent).toContain("Agents not connected");
    expect(down.textContent).toContain("can't reach this machine");
    expect(down.textContent).toContain("trying again");
    expect(down.getAttribute("title")).toBe("connect ETIMEDOUT");
    expect(screen.queryByTestId("machine-door-3")).toBeNull();
  });
});
