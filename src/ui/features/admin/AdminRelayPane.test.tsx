/**
 * AdminRelayPane — the admin's path through the Relay section against a fake
 * server: reading the in-effect line, adding an opening, removing one (asks
 * first), "all machines" on and off, and rows pointing at something gone.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { autoAnswerKitDialogs, __resetKitDialogsForTests } from "@/components/kit";
import { getRelayOverview } from "@/api/relay-isolation-api";
import type { NewRelayOpening, RelayOpening, RelayOverview, RelayStatus } from "@/api/relay-isolation-api";
import { AdminRelayPane } from "./AdminRelayPane";

const server = vi.hoisted(() => ({
  state: null as unknown as {
    status: RelayStatus | null;
    all: { id: number; openedBy: string; openedAt: string } | null;
    openings: RelayOpening[];
    nextId: number;
    reachLimit: number;
  },
  limitsSet: [] as number[],
  added: [] as unknown[],
  removed: [] as number[],
  addError: null as Error | null,
}));

const MACHINES = [
  { machineId: "10", name: "t1000", address: "100.99.149.8", local: true },
  { machineId: "20", name: "cara-box", address: "10.0.0.20:2222", local: false },
  { machineId: "30", name: "ceo-box", address: "10.0.0.30", local: false },
];
const AGENTS = [
  { mxid: "@ace:s", name: "ace", machineId: "20", machineName: "cara-box" },
  { mxid: "@boss:s", name: "boss", machineId: "30", machineName: "ceo-box" },
];

function machineEnd(id: string) {
  const m = MACHINES.find((x) => x.machineId === id)!;
  return { type: "machine" as const, machineId: id, name: m.name, address: m.address, gone: false };
}
function agentEnd(mxid: string) {
  const a = AGENTS.find((x) => x.mxid === mxid)!;
  return { type: "agent" as const, mxid, name: a.name, machineName: a.machineName, gone: false };
}

vi.mock("@/api/relay-isolation-api", () => ({
  getRelayOverview: vi.fn(async (): Promise<RelayOverview> => ({
    status: server.state.status,
    allMachines: server.state.all,
    openings: server.state.openings,
    machines: MACHINES,
    agents: AGENTS,
    takoyakiMachine: MACHINES[0],
    reachLimit: server.state.reachLimit,
  })),
  setRelayReachLimit: vi.fn(async (n: number) => {
    server.limitsSet.push(n);
    server.state.reachLimit = n;
    server.state.status = { inEffect: false, confirmedAt: 1, lastError: null, failingSince: null };
  }),
  addRelayOpening: vi.fn(async (o: NewRelayOpening) => {
    if (server.addError) throw server.addError;
    server.added.push(o);
    const id = server.state.nextId++;
    if (o.kind === "all") {
      server.state.all = { id, openedBy: "ann", openedAt: "2026-12-17 10:00:00" };
    } else {
      const ends =
        o.kind === "machine-machine"
          ? [machineEnd(o.a), machineEnd(o.b)]
          : o.kind === "agent-agent"
            ? [agentEnd(o.a), agentEnd(o.b)]
            : [agentEnd(o.agent), machineEnd(o.machine)];
      server.state.openings.push({
        id,
        kind: o.kind,
        ends: ends as RelayOpening["ends"],
        gone: false,
        openedBy: "ann",
        openedAt: "2026-12-17 10:00:00",
      });
    }
    // Takoyaki marks the change not yet in effect until the relay confirms.
    server.state.status = { inEffect: false, confirmedAt: 1, lastError: null, failingSince: null };
  }),
  removeRelayOpening: vi.fn(async (id: number) => {
    server.removed.push(id);
    if (server.state.all?.id === id) server.state.all = null;
    server.state.openings = server.state.openings.filter((o) => o.id !== id);
    server.state.status = { inEffect: false, confirmedAt: 1, lastError: null, failingSince: null };
  }),
}));

beforeEach(() => {
  server.state = {
    status: { inEffect: true, confirmedAt: 1, lastError: null, failingSince: null },
    all: null,
    openings: [],
    nextId: 1,
    reachLimit: 10,
  };
  server.limitsSet = [];
  server.added = [];
  server.removed = [];
  server.addError = null;
});

afterEach(() => {
  __resetKitDialogsForTests();
});

async function ready() {
  render(<AdminRelayPane />);
  await screen.findByTestId("admin-relay-pane");
}

describe("AdminRelayPane", () => {
  it("starts walled off: in effect, no openings, all machines off, Takoyaki's own machine named", async () => {
    await ready();
    expect(screen.getByTestId("relay-status").textContent).toMatch(/^In effect/);
    expect(within(screen.getByTestId("relay-openings")).getByText("No openings")).toBeTruthy();
    expect((screen.getByTestId("relay-all-switch") as HTMLInputElement).checked).toBe(false);
    const own = screen.getByTestId("relay-own-machine");
    expect(own.textContent).toMatch(/t1000/);
    expect(own.textContent).toMatch(/outside isolation/);
  });

  it("shows the reach limit beside all machines and changes it on Enter or leaving the box", async () => {
    await ready();
    const box = screen.getByTestId("relay-reach-limit-input") as HTMLInputElement;
    expect(box.value).toBe("10");
    expect(within(screen.getByTestId("relay-all")).getByText("Agents one agent can message")).toBeTruthy();
    fireEvent.change(box, { target: { value: "25" } });
    fireEvent.submit(box.closest("form")!);
    await waitFor(() => expect(server.limitsSet).toEqual([25]));
    await waitFor(() => expect(screen.getByTestId("relay-status").textContent).not.toMatch(/^In effect/));
    fireEvent.change(box, { target: { value: "4" } });
    fireEvent.blur(box);
    await waitFor(() => expect(server.limitsSet).toEqual([25, 4]));
    await waitFor(() => expect(box.value).toBe("4"));
  });

  it("reach limit: refuses anything but a whole number from 1 to 100, and Esc puts the saved one back", async () => {
    await ready();
    const box = screen.getByTestId("relay-reach-limit-input") as HTMLInputElement;
    for (const bad of ["0", "101", "2.5", ""]) {
      fireEvent.change(box, { target: { value: bad } });
      fireEvent.submit(box.closest("form")!);
      expect(screen.getByTestId("relay-reach-limit-invalid").textContent).toMatch(/whole number from 1 to 100/);
    }
    expect(server.limitsSet).toEqual([]);
    fireEvent.keyDown(box, { key: "Escape" });
    expect(box.value).toBe("10");
    expect(screen.queryByTestId("relay-reach-limit-invalid")).toBeNull();
  });

  it("adds an opening between two machines and shows it as not yet in effect", async () => {
    await ready();
    fireEvent.change(screen.getByTestId("relay-add-first"), { target: { value: "20" } });
    fireEvent.change(screen.getByTestId("relay-add-second"), { target: { value: "30" } });
    fireEvent.click(screen.getByTestId("relay-add-submit"));
    await waitFor(() => expect(screen.getByTestId("relay-opening-1")).toBeTruthy());
    expect(server.added).toEqual([{ kind: "machine-machine", a: "20", b: "30" }]);
    const row = screen.getByTestId("relay-opening-1");
    expect(row.textContent).toMatch(/cara-box ↔ ceo-box/);
    expect(row.textContent).toMatch(/10\.0\.0\.20:2222/);
    expect(row.textContent).toMatch(/Opened by ann/);
    expect(screen.getByTestId("relay-status").textContent).toMatch(/Not yet in effect — waiting for the relay/);
  });

  it("offers machines for two machines, agents for two agents, and one of each for agent and machine", async () => {
    await ready();
    const optionTexts = (id: string) =>
      Array.from((screen.getByTestId(id) as HTMLSelectElement).options).map((o) => o.textContent);
    expect(optionTexts("relay-add-first")).toContain("cara-box — 10.0.0.20:2222");
    fireEvent.change(screen.getByTestId("relay-add-kind"), { target: { value: "agent-agent" } });
    expect(optionTexts("relay-add-first")).toContain("ace — cara-box");
    expect(optionTexts("relay-add-second")).toContain("boss — ceo-box");
    fireEvent.change(screen.getByTestId("relay-add-kind"), { target: { value: "agent-machine" } });
    expect(optionTexts("relay-add-first")).toContain("ace — cara-box");
    expect(optionTexts("relay-add-second")).toContain("ceo-box — 10.0.0.30");
    fireEvent.change(screen.getByTestId("relay-add-first"), { target: { value: "@ace:s" } });
    // ace lives on cara-box, which it always reaches: not offered.
    expect(optionTexts("relay-add-second")).not.toContain("cara-box — 10.0.0.20:2222");
    fireEvent.change(screen.getByTestId("relay-add-second"), { target: { value: "30" } });
    fireEvent.click(screen.getByTestId("relay-add-submit"));
    await waitFor(() => expect(server.added).toEqual([{ kind: "agent-machine", agent: "@ace:s", machine: "30" }]));
    await waitFor(() => expect(screen.getByTestId("relay-opening-1").textContent).toMatch(/ace \(cara-box\) ↔ ceo-box/));
  });

  it("can't add until both ends are picked, and not the same machine twice", async () => {
    await ready();
    const submit = screen.getByTestId("relay-add-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("relay-add-first"), { target: { value: "20" } });
    fireEvent.change(screen.getByTestId("relay-add-second"), { target: { value: "20" } });
    expect(submit.disabled).toBe(true);
  });

  it("shows the server's reason when an add is refused", async () => {
    server.addError = Object.assign(new Error("Request failed"), {
      response: { data: { error: "that opening is already there" } },
    });
    await ready();
    fireEvent.change(screen.getByTestId("relay-add-first"), { target: { value: "20" } });
    fireEvent.change(screen.getByTestId("relay-add-second"), { target: { value: "30" } });
    fireEvent.click(screen.getByTestId("relay-add-submit"));
    await waitFor(() => expect(screen.getByTestId("relay-action-error").textContent).toMatch(/already there/));
    // The choices stay, so the admin can change one and try again.
    expect((screen.getByTestId("relay-add-first") as HTMLSelectElement).value).toBe("20");
    expect((screen.getByTestId("relay-add-second") as HTMLSelectElement).value).toBe("30");
  });

  it("removing asks first, warning that rooms freeze; cancelling keeps it", async () => {
    server.state.openings = [
      { id: 7, kind: "machine-machine", ends: [machineEnd("20"), machineEnd("30")], gone: false, openedBy: "ann", openedAt: "2026-12-17 10:00:00" },
    ];
    await ready();
    let dialogs = autoAnswerKitDialogs({ confirm: false });
    fireEvent.click(screen.getByTestId("relay-opening-remove-7"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(String(dialogs.calls[0].opts.body)).toMatch(/freeze until it's reopened/);
    expect(server.removed).toEqual([]);

    dialogs = autoAnswerKitDialogs({ confirm: true });
    fireEvent.click(screen.getByTestId("relay-opening-remove-7"));
    await waitFor(() => expect(server.removed).toEqual([7]));
    await waitFor(() => expect(screen.queryByTestId("relay-opening-7")).toBeNull());
  });

  it("all machines: turning on needs no confirm and marks the other openings as not needed; turning off asks pointedly", async () => {
    server.state.openings = [
      { id: 7, kind: "machine-machine", ends: [machineEnd("20"), machineEnd("30")], gone: false, openedBy: "ann", openedAt: "2026-12-17 10:00:00" },
    ];
    await ready();
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    fireEvent.click(screen.getByTestId("relay-all-switch"));
    await waitFor(() => expect((screen.getByTestId("relay-all-switch") as HTMLInputElement).checked).toBe(true));
    expect(dialogs.calls).toHaveLength(0);
    expect(server.added).toEqual([{ kind: "all" }]);
    expect(screen.getByTestId("relay-opening-moot-7")).toBeTruthy();

    fireEvent.click(screen.getByTestId("relay-all-switch"));
    await waitFor(() => expect((screen.getByTestId("relay-all-switch") as HTMLInputElement).checked).toBe(false));
    expect(dialogs.calls).toHaveLength(1);
    expect(String(dialogs.calls[0].opts.body)).toMatch(/most of its rooms/);
    // The other opening is still there, and applies again.
    expect(screen.getByTestId("relay-opening-7")).toBeTruthy();
    expect(screen.queryByTestId("relay-opening-moot-7")).toBeNull();
  });

  it("an opening pointing at something gone stays listed and says so", async () => {
    server.state.openings = [
      {
        id: 9,
        kind: "agent-agent",
        ends: [agentEnd("@ace:s"), { type: "agent", mxid: "@old:s", name: "old", machineName: null, gone: true }],
        gone: true,
        openedBy: "ann",
        openedAt: "2026-12-17 10:00:00",
      },
    ];
    await ready();
    expect(screen.getByTestId("relay-opening-9").textContent).toMatch(/ace \(cara-box\) ↔ old/);
    expect(screen.getByTestId("relay-opening-gone-9").textContent).toBe("No longer exists");
  });

  it("a relay that isn't taking the rules says since when and why", async () => {
    const since = new Date(2026, 11, 17, 14, 14).getTime();
    server.state.status = { inEffect: false, confirmedAt: since - 60_000, lastError: "relay answered 502", failingSince: since };
    await ready();
    const line = screen.getByTestId("relay-status").textContent ?? "";
    expect(line).toMatch(/^Not yet in effect/);
    expect(line).toMatch(/relay answered 502/);
    expect(line).toMatch(/haven't reached the relay since/);
    expect(line).toContain(new Date(since).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }));
  });

  it("an older load answering late doesn't put back the list as it was before a later change", async () => {
    const row = (id: number): RelayOpening => ({
      id, kind: "machine-machine", ends: [machineEnd("20"), machineEnd("30")], gone: false, openedBy: "ann", openedAt: "2026-12-17 10:00:00",
    });
    server.state.openings = [row(7), row(8)];
    await ready();
    autoAnswerKitDialogs({ confirm: true });
    // The load after the first removal is slow and comes back carrying the list from before.
    let releaseStale: () => void = () => {};
    const stale: RelayOverview = {
      status: { inEffect: true, confirmedAt: 1, lastError: null, failingSince: null },
      allMachines: null, openings: [row(7), row(8)], machines: MACHINES, agents: AGENTS, takoyakiMachine: MACHINES[0], reachLimit: 10,
    };
    vi.mocked(getRelayOverview).mockImplementationOnce(
      () => new Promise<RelayOverview>((resolve) => (releaseStale = () => resolve(stale))),
    );
    fireEvent.click(screen.getByTestId("relay-opening-remove-7"));
    await waitFor(() => expect(server.removed).toEqual([7]));
    fireEvent.click(screen.getByTestId("relay-opening-remove-8"));
    await waitFor(() => expect(screen.getByText("No openings")).toBeTruthy());
    releaseStale();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("No openings")).toBeTruthy();
    expect(screen.queryByTestId("relay-opening-7")).toBeNull();
    expect(screen.getByTestId("relay-status").textContent).toMatch(/^Not yet in effect/);
  });
});
