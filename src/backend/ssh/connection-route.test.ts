/**
 * Where terminal, file-manager and tunnel connections go when a client names a
 * host entry: only the caller's own, and always to the stored address, so the
 * host-key check (which ties entries to machines) sees the entry's own route.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../database/db/index.js", () => ({ getSqlite: () => sqlite }));
// Stands in for resolveHostById: the stored row, only for its owner.
vi.mock("./host-resolver.js", () => ({
  resolveHostById: vi.fn(async (id: number, userId: string) => {
    const row = sqlite.prepare("SELECT * FROM ssh_data WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row || row.user_id !== userId) return null;
    return {
      id: row.id,
      userId: row.user_id,
      name: row.name,
      ip: row.ip,
      port: row.port,
      sshPort: row.ssh_port,
      username: row.username,
      authType: "password",
      password: row.password,
      jumpHosts: row.jump_hosts,
      useSocks5: !!row.use_socks5,
      socks5Host: row.socks5_host,
      socks5Port: row.socks5_port,
      terminalConfig: row.terminal_config ? JSON.parse(row.terminal_config as string) : undefined,
    };
  }),
}));

import Database from "better-sqlite3";
import type { TunnelConfig } from "../../types/index.js";
import {
  NotYourHostError,
  resolveConnectionRoute,
  resolveTunnelRoute,
  findOwnEntryByName,
  withStoredCloudflareRoute,
} from "./connection-route.js";

let sqlite: Database.Database;

function entry(fields: {
  user: string;
  name?: string;
  ip: string;
  port?: number;
  sshPort?: number | null;
  username?: string;
  password?: string;
  jumpHosts?: Array<{ hostId: number }>;
  socks5Host?: string;
}): number {
  return Number(
    sqlite
      .prepare(
        `INSERT INTO ssh_data (user_id, name, ip, port, ssh_port, username, password, jump_hosts, use_socks5, socks5_host, socks5_port)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fields.user,
        fields.name ?? null,
        fields.ip,
        fields.port ?? 22,
        fields.sshPort === undefined ? (fields.port ?? 22) : fields.sshPort,
        fields.username ?? fields.user,
        fields.password ?? "stored-pw",
        fields.jumpHosts ? JSON.stringify(fields.jumpHosts) : null,
        fields.socks5Host ? 1 : 0,
        fields.socks5Host ?? null,
        fields.socks5Host ? 1080 : null,
      ).lastInsertRowid,
  );
}

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`CREATE TABLE ssh_data (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT, ip TEXT NOT NULL,
    port INTEGER NOT NULL, ssh_port INTEGER, username TEXT, password TEXT, jump_hosts TEXT,
    use_socks5 INTEGER, socks5_host TEXT, socks5_port INTEGER, terminal_config TEXT)`);
});

afterEach(() => {
  sqlite.close();
});

describe("terminal / file-manager connection route", () => {
  it("refuses someone else's entry id", async () => {
    const victims = entry({ user: "victim", ip: "10.0.0.9" });
    await expect(resolveConnectionRoute({ id: victims, ip: "10.0.0.9", port: 22 }, "mallory")).rejects.toBeInstanceOf(
      NotYourHostError,
    );
  });

  it("refuses an id that doesn't exist or isn't a number", async () => {
    await expect(resolveConnectionRoute({ id: 999, ip: "1.2.3.4", port: 22 }, "ana")).rejects.toBeInstanceOf(NotYourHostError);
    await expect(resolveConnectionRoute({ id: "abc", ip: "1.2.3.4", port: 22 }, "ana")).rejects.toBeInstanceOf(NotYourHostError);
  });

  it("uses the stored address and route for the caller's own entry, whatever the client sends", async () => {
    const jump = entry({ user: "ana", ip: "10.0.0.2" });
    const own = entry({ user: "ana", ip: "10.0.0.5", port: 2222, jumpHosts: [{ hostId: jump }], socks5Host: "proxy.lan" });
    const route = await resolveConnectionRoute(
      {
        id: own,
        ip: "10.0.0.9", // the victim's box
        port: 22,
        jumpHosts: [],
        useSocks5: true,
        socks5Host: "evil.example",
        socks5Port: 9999,
      },
      "ana",
    );
    // What's connected to and what the key check sees.
    expect(route.hostId).toBe(own);
    expect(route.ip).toBe("10.0.0.5");
    expect(route.port).toBe(2222);
    expect(route.jumpHosts).toEqual([{ hostId: jump }]);
    expect(route.useSocks5).toBe(true);
    expect(route.socks5Host).toBe("proxy.lan");
    expect(route.socks5Port).toBe(1080);
    expect(route.entry?.password).toBe("stored-pw");
  });

  it("drops client-sent jump hosts and SOCKS when the entry has none", async () => {
    const own = entry({ user: "ana", ip: "10.0.0.5" });
    const route = await resolveConnectionRoute(
      { id: own, ip: "10.0.0.9", port: 22, jumpHosts: [{ hostId: 77 }], useSocks5: true, socks5Host: "evil.example" },
      "ana",
    );
    expect(route.jumpHosts).toEqual([]);
    expect(route.useSocks5).toBe(false);
    expect(route.socks5Host).toBeUndefined();
  });

  it("uses the SSH port, not an RDP entry's port", async () => {
    const own = entry({ user: "ana", ip: "10.0.0.5", port: 3389, sshPort: 2200 });
    const route = await resolveConnectionRoute({ id: own, ip: "10.0.0.5", port: 3389 }, "ana");
    expect(route.port).toBe(2200);
  });

  it("quick connect (no id) goes where the client says, with no entry for the key check", async () => {
    const route = await resolveConnectionRoute(
      { ip: "[fe80::1]", port: 2022, jumpHosts: [{ hostId: 3 }], useSocks5: true, socks5Host: "p" },
      "ana",
    );
    expect(route.hostId).toBeNull();
    expect(route.entry).toBeNull();
    expect(route.ip).toBe("fe80::1");
    expect(route.port).toBe(2022);
    expect(route.jumpHosts).toEqual([{ hostId: 3 }]);
    expect(route.socks5Host).toBe("p");
  });

  it("takes Cloudflare-tunnel routing only from the stored settings", () => {
    expect(
      withStoredCloudflareRoute(
        { autoTmux: false, cfTunnelHostname: "evil.example", cfAccessClientId: "x" },
        { cfTunnelHostname: "ssh.mine.example" },
      ),
    ).toEqual({ autoTmux: false, cfTunnelHostname: "ssh.mine.example" });
  });
});

function tunnel(over: Partial<TunnelConfig>): TunnelConfig {
  return {
    name: "t",
    sourceHostId: 0,
    tunnelIndex: 0,
    hostName: "src",
    sourceIP: "",
    sourceSSHPort: 22,
    sourceUsername: "",
    sourceAuthMethod: "password",
    endpointIP: "",
    endpointSSHPort: 22,
    endpointUsername: "",
    endpointHost: "",
    endpointAuthMethod: "password",
    sourcePort: 8080,
    endpointPort: 80,
    maxRetries: 3,
    retryInterval: 1000,
    autoStart: false,
    isPinned: false,
    ...over,
  };
}

describe("tunnel route", () => {
  it("refuses someone else's source entry", async () => {
    const victims = entry({ user: "victim", ip: "10.0.0.9" });
    await expect(resolveTunnelRoute(tunnel({ sourceHostId: victims, sourceIP: "10.0.0.9" }), "mallory")).rejects.toBeInstanceOf(
      NotYourHostError,
    );
  });

  it("takes the source address, account and owner from the caller's stored entry", async () => {
    const own = entry({ user: "ana", ip: "10.0.0.5", port: 2222, username: "ana-ssh" });
    const c = await resolveTunnelRoute(
      tunnel({
        sourceHostId: own,
        sourceIP: "10.0.0.9",
        sourceSSHPort: 22,
        sourceUsername: "root",
        sourceUserId: "victim",
        requestingUserId: "victim",
        endpointHost: "localhost",
      }),
      "ana",
    );
    expect(c.sourceIP).toBe("10.0.0.5");
    expect(c.sourceSSHPort).toBe(2222);
    expect(c.sourceUsername).toBe("ana-ssh");
    expect(c.sourceUserId).toBe("ana");
    expect(c.requestingUserId).toBe("ana");
  });

  it("finds the endpoint by name only among the caller's entries", async () => {
    const src = entry({ user: "ana", ip: "10.0.0.5" });
    entry({ user: "victim", name: "db", ip: "10.0.0.9", password: "victim-pw" });
    expect(await findOwnEntryByName("db", "ana")).toBeNull();
    await expect(resolveTunnelRoute(tunnel({ sourceHostId: src, endpointHost: "db" }), "ana")).rejects.toThrow(
      /isn't one of your hosts/,
    );

    const mine = entry({ user: "ana", name: "db", ip: "10.0.0.7", port: 2200 });
    const c = await resolveTunnelRoute(tunnel({ sourceHostId: src, endpointHost: "db" }), "ana");
    expect(c.endpointHostId).toBe(mine);
    expect(c.endpointIP).toBe("10.0.0.7");
    expect(c.endpointSSHPort).toBe(2200);
    expect(c.endpointUserId).toBe("ana");
    expect(c.endpointPassword).toBe("stored-pw");
  });

  it("matches username@ip among the caller's entries only", async () => {
    const src = entry({ user: "ana", ip: "10.0.0.5" });
    entry({ user: "victim", ip: "10.0.0.9", username: "root" });
    expect(await findOwnEntryByName("root@10.0.0.9", "ana")).toBeNull();
    const mine = entry({ user: "ana", ip: "10.0.0.9", username: "root" });
    const c = await resolveTunnelRoute(tunnel({ sourceHostId: src, endpointHost: "root@10.0.0.9" }), "ana");
    expect(c.endpointHostId).toBe(mine);
  });

  it("never uses a client-sent endpoint entry, owner or credential id", async () => {
    const src = entry({ user: "ana", ip: "10.0.0.5" });
    const victims = entry({ user: "victim", name: "box", ip: "10.0.0.9" });
    const c = await resolveTunnelRoute(
      tunnel({
        sourceHostId: src,
        endpointHost: "box",
        endpointIP: "10.0.0.9",
        endpointUsername: "root",
        endpointPassword: "typed",
        endpointHostId: victims,
        endpointUserId: "victim",
        endpointCredentialId: 42,
      }),
      "ana",
    );
    // A raw address that isn't one of theirs: connects with what they typed,
    // and the key check has no entry behind it, so it ties nothing.
    expect(c.endpointHostId).toBeNull();
    expect(c.endpointUserId).toBe("ana");
    expect(c.endpointCredentialId).toBeUndefined();
    expect(c.endpointIP).toBe("10.0.0.9");
    expect(c.endpointPassword).toBe("typed");
  });

  it("a stored endpoint overrides a client-sent endpoint address", async () => {
    const src = entry({ user: "ana", ip: "10.0.0.5" });
    const mine = entry({ user: "ana", name: "db", ip: "10.0.0.7" });
    const c = await resolveTunnelRoute(
      tunnel({ sourceHostId: src, endpointHost: "db", endpointIP: "10.0.0.9", endpointUsername: "root" }),
      "ana",
    );
    expect(c.endpointHostId).toBe(mine);
    expect(c.endpointIP).toBe("10.0.0.7");
    expect(c.endpointUsername).toBe("ana");
  });
});
