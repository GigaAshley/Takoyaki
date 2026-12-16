/**
 * Admin → Services as an admin drives it: the list with each service's
 * state, one service deeper (settings, keys, machines, activity, people's
 * keys), and back. The API is a small in-memory stand-in for the server, so
 * each change shows up the way the real panel reloads it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { KeyStoreInfo, MachineCredential, ServiceDetail } from "@/api/agent-services-admin-api";
import { autoAnswerKitDialogs, __resetKitDialogsForTests } from "@/components/kit";

const server = vi.hoisted(() => ({
  services: [] as ServiceDetail[],
  keys: new Map<string, string>(),
  keyStore: {} as KeyStoreInfo,
  refuseSaves: null as string | null,
  creds: [] as MachineCredential[],
  /** Connections bound to the app ID, for the "disconnects N people" check. */
  appId: "1000.OLD",
}));

vi.mock("@/api/agent-services-admin-api", () => {
  const find = (name: string) => server.services.find((s) => s.name === name)!;
  /** Recompute what the server derives: needed keys, missing, state. */
  const derive = (s: ServiceDetail) => {
    const provider = s.settings.find((x) => x.name === "provider")?.value ?? "";
    for (const k of s.keys) {
      if (s.name === "stt") k.needed = k.name === `${provider.toUpperCase()}_API_KEY`;
      k.isSet = server.keys.has(`${s.name}/${k.name}`);
      k.updatedAt = k.isSet ? "2026-11-26T00:00:00Z" : null;
    }
    s.missing = [
      ...s.settings.filter((x) => x.required && !x.value).map((x) => x.label),
      ...s.keys.filter((k) => k.needed && !k.isSet).map((k) => k.label),
    ];
    if (s.missing.length > 0) s.state = "not_set_up";
    else if (s.state === "not_set_up") s.state = "ready";
    s.machinesOn = s.machines.filter((m) => m.enabled).length;
    s.machinesTotal = s.machines.length;
    return s;
  };
  return {
    listAgentServices: vi.fn(async () => ({
      keyStore: server.keyStore,
      services: server.services.map((s) => ({ ...derive(s) })),
      machines: structuredClone(server.creds),
    })),
    revokeMachineCredential: vi.fn(async (machineId: string) => {
      Object.assign(server.creds.find((c) => c.machineId === machineId)!, {
        state: "revoked",
        revokedAt: new Date().toISOString(),
        revokedBy: "pat",
      });
    }),
    issueMachineCredential: vi.fn(async (machineId: string) => {
      Object.assign(server.creds.find((c) => c.machineId === machineId)!, {
        state: "active",
        issuedAt: new Date().toISOString(),
        revokedAt: null,
        revokedBy: null,
      });
    }),
    getAgentService: vi.fn(async (name: string) => ({ keyStore: server.keyStore, service: structuredClone(derive(find(name))) })),
    setServiceKey: vi.fn(async (service: string, key: string, value: string) => {
      if (server.refuseSaves) throw new Error(server.refuseSaves);
      server.keys.set(`${service}/${key}`, value);
    }),
    removeServiceKey: vi.fn(async (service: string, key: string) => {
      server.keys.delete(`${service}/${key}`);
    }),
    setServiceSetting: vi.fn(async (service: string, setting: string, value: string) => {
      find(service).settings.find((x) => x.name === setting)!.value = value;
    }),
    setServiceMachine: vi.fn(async (service: string, machineId: string, enabled: boolean) => {
      find(service).machines.find((m) => m.machineId === machineId)!.enabled = enabled;
    }),
    setPersonKey: vi.fn(async (service: string, userId: string, key: string) => {
      find(service).personKeys!.people.find((p) => p.userId === userId)!.set[key] = "2026-11-26T00:00:00Z";
    }),
    removePersonKey: vi.fn(),
    DisconnectsPeopleError: class DisconnectsPeopleError extends Error {
      constructor(message: string, public count: number) {
        super(message);
      }
    },
    setProviderKey: vi.fn(async (provider: string, key: string, value: string, confirm = false) => {
      if (key === "CLIENT_ID" && value !== server.appId && !confirm) {
        const mod = (await import("@/api/agent-services-admin-api")) as unknown as {
          DisconnectsPeopleError: new (m: string, n: number) => Error;
        };
        throw new mod.DisconnectsPeopleError("A different app ID disconnects 1 person; they'll each need to connect again.", 1);
      }
      if (key === "CLIENT_ID") server.appId = value;
      const app = find("zoho-mail").account!.provider;
      app.keys.find((k) => k.name === key)!.isSet = true;
    }),
    removeProviderKey: vi.fn(async (_provider: string, _key: string, confirm = false) => {
      if (!confirm) {
        const mod = (await import("@/api/agent-services-admin-api")) as unknown as {
          DisconnectsPeopleError: new (m: string, n: number) => Error;
        };
        throw new mod.DisconnectsPeopleError("Removing it disconnects 3 people; they'll each need to connect again once it's back.", 3);
      }
    }),
    addServiceConnection: vi.fn(async (service: string, c: { name: string; note: string; value: string }) => {
      const conns = find(service).connections!;
      if (conns.items.some((x) => x.name.toLowerCase() === c.name.toLowerCase())) throw new Error(`There's already one called ${c.name}.`);
      conns.items.push({ id: conns.items.length + 1, name: c.name, note: c.note || null, isSet: true, machineIds: [], state: "unused", lastFault: null, lastUsedAt: null });
    }),
    updateServiceConnection: vi.fn(async (service: string, id: number, change: { name?: string; note?: string }) => {
      const c = find(service).connections!.items.find((x) => x.id === id)!;
      if (change.name !== undefined) c.name = change.name;
      if (change.note !== undefined) c.note = change.note || null;
    }),
    removeServiceConnection: vi.fn(async (service: string, id: number) => {
      const conns = find(service).connections!;
      conns.items = conns.items.filter((x) => x.id !== id);
    }),
    setServiceConnectionMachine: vi.fn(async (service: string, id: number, machineId: string, on: boolean) => {
      const c = find(service).connections!.items.find((x) => x.id === id)!;
      c.machineIds = on ? [...c.machineIds, machineId] : c.machineIds.filter((m) => m !== machineId);
    }),
    setPersonLevel: vi.fn(async (service: string, userId: string, level: string) => {
      const p = find(service).account!.people.find((x) => x.userId === userId)!;
      p.level = level;
      if (level === "none") p.state = "not_connected";
    }),
  };
});

import * as api from "@/api/agent-services-admin-api";
import { AdminServicesPane } from "./AdminServicesPane";

const usage = { sinceAt: "2026-10-27T00:00:00Z", requests: 0, failed: 0, byMachine: [], recentErrors: [] };
const machines = () => [
  { machineId: "1", name: "t1000", enabled: false },
  { machineId: "2", name: "thenasty", enabled: false },
];

function seed() {
  server.keyStore = { kind: "database", label: "the database", problem: null, unreachableSince: null };
  server.refuseSaves = null;
  server.creds = [
    { machineId: "1", name: "t1000", state: "active", issuedAt: new Date(Date.now() - 3 * 3600_000).toISOString(), revokedAt: null, revokedBy: null },
    { machineId: "2", name: "thenasty", state: "pending", issuedAt: null, revokedAt: null, revokedBy: null },
  ];
  server.keys = new Map([["agent-phone/TWILIO_AUTH_TOKEN", "tok"]]);
  server.services = [
    {
      name: "agent-phone",
      title: "Phone calls",
      description: "Ring a user's phone, speak a message, return their reply",
      state: "failing",
      missing: [],
      keyProblem: null,
      lastUsedAt: "2026-11-25T00:00:00Z",
      machinesOn: 0,
      machinesTotal: 0,
      failingConnections: [],
      connections: null,
      keys: [{ name: "TWILIO_AUTH_TOKEN", label: "Twilio auth token", description: "Twilio console", needed: true, isSet: true, updatedAt: null }],
      settings: [],
      machines: machines(),
      account: null,
      lastFault: { at: "2026-11-25T00:00:00Z", code: "placement_error" },
      usage: {
        ...usage,
        requests: 3,
        failed: 1,
        byMachine: [{ machineId: "1", name: "t1000", requests: 3, failed: 1, lastAt: "2026-11-25T00:00:00Z" }],
        recentErrors: [{ at: "2026-11-25T00:00:00Z", machineId: "1", name: "t1000", code: "placement_error", fault: true }],
      },
      personKeys: null,
    },
    {
      name: "stt",
      title: "Speech to text",
      description: "Transcribe an audio file",
      state: "not_set_up",
      missing: [],
      keyProblem: null,
      lastUsedAt: null,
      machinesOn: 0,
      machinesTotal: 0,
      failingConnections: [],
      connections: null,
      keys: [
        { name: "GROQ_API_KEY", label: "Groq API key", description: "console.groq.com", needed: false, isSet: false, updatedAt: null },
        { name: "MISTRAL_API_KEY", label: "Mistral API key", description: "console.mistral.ai", needed: false, isSet: false, updatedAt: null },
      ],
      settings: [
        {
          name: "provider",
          label: "Provider",
          description: "Who transcribes the audio.",
          options: [
            { value: "bedrock", label: "Amazon" },
            { value: "groq", label: "Groq" },
            { value: "mistral", label: "Mistral" },
          ],
          text: null,
          required: true,
          value: "",
        },
      ],
      machines: machines(),
      account: null,
      lastFault: null,
      usage,
      personKeys: null,
    },
    {
      name: "zoho",
      title: "Zoho",
      description: "CRM",
      state: "ready",
      missing: [],
      keyProblem: null,
      lastUsedAt: null,
      machinesOn: 0,
      machinesTotal: 0,
      failingConnections: [],
      connections: null,
      keys: [],
      settings: [],
      machines: machines(),
      account: null,
      lastFault: null,
      usage,
      personKeys: {
        keys: [{ name: "ZOHO_TOKEN", label: "Zoho token", description: null, hasFallback: false }],
        people: [{ userId: "u-zoey", username: "zoey", set: { ZOHO_TOKEN: null } }],
      },
    },
    {
      name: "zoho-mail",
      title: "Zoho Mail",
      description: "Read and send mail",
      state: "ready",
      missing: [],
      keyProblem: null,
      lastUsedAt: null,
      machinesOn: 0,
      machinesTotal: 0,
      failingConnections: [],
      connections: null,
      keys: [],
      settings: [],
      machines: machines(),
      lastFault: null,
      usage,
      personKeys: null,
      account: {
        provider: {
          name: "zoho",
          title: "Zoho",
          setupHint: "In Zoho's API console, add a Server-based Application.",
          returnAddress: "https://tako.example.com/users/services/connect/return",
          keys: [
            { name: "CLIENT_ID", label: "App ID", description: "Client ID", isSet: true, updatedAt: null },
            { name: "CLIENT_SECRET", label: "App secret", description: "Client Secret", isSet: false, updatedAt: null },
          ],
          pendingCancels: 0,
        },
        levels: [
          { value: "read", label: "Read", description: null },
          { value: "send", label: "Send", description: null },
        ],
        people: [
          {
            userId: "u-zoey",
            username: "zoey",
            level: "send",
            state: "connected",
            address: "zoey@example.com",
            region: "us",
            connectedAt: "2026-11-26T00:00:00Z",
            lastUsedAt: null,
            statusAt: null,
          },
          {
            userId: "u-pat",
            username: "pat",
            level: "none",
            state: "not_connected",
            address: null,
            region: null,
            connectedAt: null,
            lastUsedAt: null,
            statusAt: null,
          },
        ],
      },
    },
  ];
}

function Harness() {
  const [selected, setSelected] = useState<string | null>(null);
  return <AdminServicesPane selected={selected} onSelect={setSelected} />;
}

beforeEach(() => {
  seed();
  vi.clearAllMocks();
  __resetKitDialogsForTests();
});

describe("Admin → Services", () => {
  it("lists every service with its state and what it still needs", async () => {
    render(<Harness />);
    const phone = await screen.findByTestId("admin-service-row-agent-phone");
    expect(within(phone).getByText("Phone calls")).toBeTruthy();
    expect(screen.getByTestId("admin-service-state-agent-phone").textContent).toBe("Failing");
    expect(screen.getByTestId("admin-service-state-stt").textContent).toBe("Not set up");
    expect(screen.getByTestId("admin-service-row-stt").textContent).toContain("Needs Provider");
    expect(screen.getByTestId("admin-service-row-agent-phone").textContent).toContain("On for 0 of 2 hosts");
  });

  it("a typed setting saves what was typed, and Save shows only once it's changed", async () => {
    server.services.find((x) => x.name === "agent-phone")!.settings.push({
      name: "domains",
      label: "Also inside",
      description: "Domains",
      options: [],
      text: { placeholder: "example.org" },
      required: false,
      value: "",
    });
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-agent-phone"));
    const input = (await screen.findByTestId("admin-service-setting-domains")) as HTMLInputElement;
    expect(input.placeholder).toBe("example.org");
    expect(screen.queryByTestId("admin-service-setting-domains-save")).toBeNull();
    await user.type(input, " partner.org ");
    await user.click(screen.getByTestId("admin-service-setting-domains-save"));
    expect(api.setServiceSetting).toHaveBeenCalledWith("agent-phone", "domains", "partner.org");
    await waitFor(() =>
      expect((screen.getByTestId("admin-service-setting-domains") as HTMLInputElement).value).toBe("partner.org"),
    );
    expect(screen.queryByTestId("admin-service-setting-domains-save")).toBeNull();
  });

  it("sets speech to text up: pick a provider, its key is asked for, save it, and it's ready", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-stt"));
    await screen.findByTestId("admin-service-view-stt");
    // Nothing picked yet: no key is asked for.
    expect(screen.queryByTestId("admin-service-keys")).toBeNull();

    await user.selectOptions(screen.getByTestId("admin-service-setting-provider"), "groq");
    expect(api.setServiceSetting).toHaveBeenCalledWith("stt", "provider", "groq");
    const input = (await screen.findByTestId("service-key-stt-GROQ_API_KEY-input")) as HTMLInputElement;
    // Only the chosen provider's key.
    expect(screen.queryByTestId("service-key-stt-MISTRAL_API_KEY")).toBeNull();
    expect(screen.getByTestId("admin-service-state").textContent).toBe("Not set up");

    expect(input.type).toBe("password");
    await user.type(input, "gq-secret");
    await user.click(screen.getByTestId("service-key-stt-GROQ_API_KEY-save"));
    expect(api.setServiceKey).toHaveBeenCalledWith("stt", "GROQ_API_KEY", "gq-secret");
    await waitFor(() => expect(screen.getByTestId("admin-service-state").textContent).toBe("Ready"));
    expect(screen.getByTestId("service-key-stt-GROQ_API_KEY-status").textContent).toMatch(/^Set/);
    expect((screen.getByTestId("service-key-stt-GROQ_API_KEY-input") as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain("gq-secret");
  });

  it("lists each host's credential; Revoke asks first, and Issue new brings it back", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    try {
      const user = userEvent.setup();
      render(<Harness />);
      const t1000 = await screen.findByTestId("admin-service-credential-1");
      expect(t1000.textContent).toContain("Active · replaced 3h ago");
      expect(screen.getByTestId("admin-service-credential-2").textContent).toContain("Getting its credential");
      expect(screen.queryByTestId("admin-service-credential-revoke-2")).toBeNull();
      await user.click(screen.getByTestId("admin-service-credential-revoke-1"));
      expect(dialogs.calls.map((c) => c.opts.title)).toEqual(["Revoke t1000's access to services?"]);
      expect(api.revokeMachineCredential).toHaveBeenCalledWith("1");
      await waitFor(() =>
        expect(screen.getByTestId("admin-service-credential-1").textContent).toContain("Revoked just now by pat"),
      );
      await user.click(screen.getByTestId("admin-service-credential-issue-1"));
      expect(api.issueMachineCredential).toHaveBeenCalledWith("1");
      await waitFor(() =>
        expect(screen.getByTestId("admin-service-credential-1").textContent).toContain("Active · replaced just now"),
      );
    } finally {
      __resetKitDialogsForTests();
    }
  });

  it("doesn't revoke when the admin cancels", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    try {
      const user = userEvent.setup();
      render(<Harness />);
      await user.click(await screen.findByTestId("admin-service-credential-revoke-1"));
      expect(api.revokeMachineCredential).not.toHaveBeenCalled();
    } finally {
      __resetKitDialogsForTests();
    }
  });

  it("switches a host on", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-agent-phone"));
    await screen.findByTestId("admin-service-machines");
    const t1000 = screen.getByTestId("admin-service-machine-1") as HTMLInputElement;
    expect(t1000.checked).toBe(false);
    await user.click(t1000);
    expect(api.setServiceMachine).toHaveBeenCalledWith("agent-phone", "1", true);
    await waitFor(() => expect((screen.getByTestId("admin-service-machine-1") as HTMLInputElement).checked).toBe(true));
  });

  it("shows why a service is failing, and its recent use by host", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-agent-phone"));
    expect((await screen.findByTestId("admin-service-fault")).textContent).toContain("the call couldn't be placed");
    const activity = screen.getByTestId("admin-service-usage");
    expect(activity.textContent).toContain("3 requests in the last 30 days, 1 failed.");
    expect(within(activity).getByText("t1000")).toBeTruthy();
    expect(screen.getByTestId("admin-service-errors").textContent).toContain("the call couldn't be placed");
  });

  it("removes a key after asking", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-agent-phone"));
    await user.click(await screen.findByTestId("service-key-agent-phone-TWILIO_AUTH_TOKEN-remove"));
    expect(dialogs.calls[0].opts.title).toBe("Remove Twilio auth token?");
    expect(api.removeServiceKey).toHaveBeenCalledWith("agent-phone", "TWILIO_AUTH_TOKEN");
    await waitFor(() => expect(screen.getByTestId("admin-service-state").textContent).toBe("Not set up"));
  });

  it("sets a person's key for a service that needs one per person", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-zoho"));
    const people = await screen.findByTestId("admin-service-people");
    expect(people.textContent).toContain("zoey · Zoho token");
    await user.type(screen.getByTestId("service-key-zoho-u-zoey-ZOHO_TOKEN-input"), "zt");
    await user.click(screen.getByTestId("service-key-zoho-u-zoey-ZOHO_TOKEN-save"));
    expect(api.setPersonKey).toHaveBeenCalledWith("zoho", "u-zoey", "ZOHO_TOKEN", "zt");
    await waitFor(() =>
      expect(screen.getByTestId("service-key-zoho-u-zoey-ZOHO_TOKEN-status").textContent).toMatch(/^Set/),
    );
  });

  it("a connected-account service shows the provider app's return address and each person's level", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-zoho-mail"));
    expect((await screen.findByTestId("admin-service-return-address")).textContent).toBe(
      "https://tako.example.com/users/services/connect/return",
    );
    const people = screen.getByTestId("admin-service-account-people");
    expect(within(people).getByTestId("admin-service-person-u-zoey").textContent).toContain("Connected · zoey@example.com");
    expect(screen.queryByTestId("admin-service-people")).toBeNull();

    await user.selectOptions(screen.getByTestId("admin-service-person-level-u-pat"), "read");
    expect(api.setPersonLevel).toHaveBeenCalledWith("zoho-mail", "u-pat", "read");
  });

  it("cutting off a connected person asks first", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-zoho-mail"));
    await user.selectOptions(await screen.findByTestId("admin-service-person-level-u-zoey"), "none");
    expect(dialogs.calls[0].opts.title).toBe("Stop zoey using Zoho Mail?");
    expect(api.setPersonLevel).not.toHaveBeenCalled();
  });

  it("a different app ID warns that it disconnects people, and saves once confirmed", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-zoho-mail"));
    await user.type(await screen.findByTestId("service-key-provider-zoho-CLIENT_ID-input"), "1000.NEW");
    await user.click(screen.getByTestId("service-key-provider-zoho-CLIENT_ID-save"));
    await waitFor(() => expect(api.setProviderKey).toHaveBeenLastCalledWith("zoho", "CLIENT_ID", "1000.NEW", true));
    expect(dialogs.calls[0].opts.title).toBe("Use a different Zoho app?");
    expect(String(dialogs.calls[0].opts.body)).toContain("disconnects 1 person");
  });

  it("removing the app's ID says who it disconnects, then removes it", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-zoho-mail"));
    await user.click(await screen.findByTestId("service-key-provider-zoho-CLIENT_ID-remove"));
    // First "remove it?", then the server's own count across every Zoho service.
    await waitFor(() => expect(dialogs.calls).toHaveLength(2));
    expect(String(dialogs.calls[1].opts.body)).toContain("disconnects 3 people");
    await waitFor(() => expect(api.removeProviderKey).toHaveBeenLastCalledWith("zoho", "CLIENT_ID", true));
  });

  it("says where keys live, and when AWS can't be reached", async () => {
    const { unmount } = render(<Harness />);
    expect((await screen.findByTestId("admin-services-store")).textContent).toBe("Keys are kept in the database.");
    unmount();
    server.keyStore = {
      kind: "parameter_store",
      label: "AWS Parameter Store under /takoyaki/t1000",
      problem: null,
      unreachableSince: new Date(Date.now() - 5 * 60_000).toISOString(),
    };
    render(<Harness />);
    const line = await screen.findByTestId("admin-services-store");
    expect(line.textContent).toContain("AWS Parameter Store under /takoyaki/t1000 hasn't answered since");
    expect(line.textContent).toContain("keep using the keys last read");
  });

  it("a save AWS refuses shows AWS's reason by the key", async () => {
    server.refuseSaves = "AWS refused to save the key: not authorized. This machine's AWS role needs ssm:PutParameter";
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-agent-phone"));
    await user.type(await screen.findByTestId("service-key-agent-phone-TWILIO_AUTH_TOKEN-input"), "new");
    await user.click(screen.getByTestId("service-key-agent-phone-TWILIO_AUTH_TOKEN-save"));
    expect((await screen.findByTestId("service-key-agent-phone-TWILIO_AUTH_TOKEN-error")).textContent).toContain(
      "ssm:PutParameter",
    );
  });

  it("‹ Services and Esc go back to the list", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-service-row-agent-phone"));
    await user.click(await screen.findByTestId("admin-service-back"));
    await screen.findByTestId("admin-services-list");
    await user.click(screen.getByTestId("admin-service-row-stt"));
    await screen.findByTestId("admin-service-view-stt");
    await user.keyboard("{Escape}");
    await screen.findByTestId("admin-services-list");
  });

  it("a service with databases: add one, edit it, tick it per host, and remove it after asking", async () => {
    server.services.push({
      name: "postgres-query",
      title: "Postgres database",
      description: "Read-only queries",
      state: "failing",
      missing: [],
      keyProblem: null,
      lastUsedAt: null,
      machinesOn: 0,
      machinesTotal: 0,
      failingConnections: ["T328"],
      keys: [],
      settings: [],
      machines: [
        { machineId: "1", name: "t1000", enabled: true },
        { machineId: "2", name: "thenasty", enabled: false },
      ],
      lastFault: null,
      usage,
      personKeys: null,
      account: null,
      connections: {
        noun: "database",
        label: "Databases",
        description: "Each database an agent may query",
        valueLabel: "Connection string",
        valueDescription: "postgres://…",
        items: [
          { id: 1, name: "T328", note: null, isSet: true, machineIds: [], state: "failing", lastFault: { at: "2026-12-16T00:00:00Z", code: "connection_failed" }, lastUsedAt: "2026-12-16T00:00:00Z" },
        ],
      },
    });
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    const user = userEvent.setup();
    render(<Harness />);
    expect((await screen.findByTestId("admin-service-row-postgres-query")).textContent).toContain("Failing: T328");
    await user.click(screen.getByTestId("admin-service-row-postgres-query"));
    expect((await screen.findByTestId("admin-service-failing-connections")).textContent).toContain("T328");
    expect(screen.getByTestId("admin-service-connection-T328-state").textContent).toBe("Failing");

    // Add: the name and connection are needed; the connection is typed, never shown.
    const add = "admin-service-connection-add";
    await user.type(screen.getByTestId(`${add}-name`), "P328");
    await user.type(screen.getByTestId(`${add}-note`), "production");
    expect((screen.getByTestId(`${add}-save`) as HTMLButtonElement).disabled).toBe(true);
    await user.type(screen.getByTestId(`${add}-value`), "postgres://u:pw@h/p328");
    expect((screen.getByTestId(`${add}-value`) as HTMLInputElement).type).toBe("password");
    await user.click(screen.getByTestId(`${add}-save`));
    expect(api.addServiceConnection).toHaveBeenCalledWith("postgres-query", { name: "P328", note: "production", value: "postgres://u:pw@h/p328" });
    expect((await screen.findByTestId("admin-service-connection-P328")).textContent).toContain("production");

    // A clashing name stays in the form with the reason.
    await user.type(screen.getByTestId(`${add}-name`), "p328");
    await user.type(screen.getByTestId(`${add}-value`), "postgres://x");
    await user.click(screen.getByTestId(`${add}-save`));
    expect((await screen.findByTestId(add)).textContent).toContain("There's already one called p328.");

    // Edit: rename and note, leaving the connection as saved.
    await user.click(screen.getByTestId("admin-service-connection-P328-edit"));
    const form = "admin-service-connection-P328-form";
    await user.clear(screen.getByTestId(`${form}-note`));
    await user.type(screen.getByTestId(`${form}-note`), "production, the live data");
    await user.click(screen.getByTestId(`${form}-save`));
    expect(api.updateServiceConnection).toHaveBeenCalledWith("postgres-query", 2, { note: "production, the live data" });

    // Ticks are offered for hosts the service is on for.
    const tick = (await screen.findByTestId("admin-service-connection-P328-on-1")) as HTMLInputElement;
    expect(screen.queryByTestId("admin-service-connection-P328-on-2")).toBeNull();
    await user.click(tick);
    expect(api.setServiceConnectionMachine).toHaveBeenCalledWith("postgres-query", 2, "1", true);
    await waitFor(() => expect(screen.getByTestId("admin-service-connection-P328").textContent).toContain("Hosts: t1000"));

    // Remove asks first, saying how many hosts lose it.
    await user.click(screen.getByTestId("admin-service-connection-P328-remove"));
    expect(dialogs.calls[0].opts.title).toBe("Remove P328?");
    expect(String(dialogs.calls[0].opts.body)).toContain("1 host uses it");
    expect(api.removeServiceConnection).toHaveBeenCalledWith("postgres-query", 2);
    await waitFor(() => expect(screen.queryByTestId("admin-service-connection-P328")).toBeNull());
  });
});

