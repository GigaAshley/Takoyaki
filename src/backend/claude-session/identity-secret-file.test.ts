// shape-tray-secrets: secrets answered in the tray are written onto the
// agent's machine, private from the moment they exist, and never anywhere else.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "os";
import path from "path";
import fs from "node:fs";
import type { Client as SSHClientType } from "ssh2";

vi.hoisted(() => {
  process.env.IDENTITIES_LOCAL_HOST_IDS = "999";
});

const execCommand = vi.fn();
vi.mock("../ssh/tmux-helper.js", () => ({ execCommand: (...a: unknown[]) => execCommand(...a) }));

import { MAX_SECRET_BYTES, secretDisplayPath, secretSlug, writeIdentitySecret } from "./identity-secret-file.js";
import { IdentityBeingArchivedError, IdentityGoneError } from "./per-identity-file.js";

describe("secretSlug", () => {
  it("is the ask id, plus the question number when the ask has several", () => {
    expect(secretSlug("db-password", 0, 1)).toBe("db-password");
    expect(secretSlug("setup", 1, 3)).toBe("setup__2");
  });
  it("keeps only safe characters, and a changed id carries a hash of the original", () => {
    expect(secretSlug("../Etc/Passwd!", 0, 1)).toMatch(/^etc-passwd-[0-9a-z]{7}$/);
    expect(secretSlug("...", 0, 1)).toMatch(/^secret-[0-9a-z]{7}$/);
  });
  it("never gives two different ids, or two questions, the same file", () => {
    const slugs = [
      secretSlug("aws-key", 0, 1),
      secretSlug("AWS Key", 0, 1),
      secretSlug("AWS-KEY", 0, 1),
      secretSlug("foo__2", 0, 1),
      secretSlug("foo", 1, 2),
      secretSlug("ключ", 0, 1),
      secretSlug("密钥", 0, 1),
    ];
    expect(new Set(slugs).size).toBe(slugs.length);
  });
});

describe("writeIdentitySecret — this machine", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-test-"));
    process.env.IDENTITIES_HOST_DIR = root;
    fs.mkdirSync(path.join(root, "ava"));
  });
  afterEach(() => {
    delete process.env.IDENTITIES_HOST_DIR;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes the exact bytes, private, in a private folder, and returns where", async () => {
    const value = "-----BEGIN KEY-----\r\n  abc \n-----END KEY-----\n";
    const where = await writeIdentitySecret("ava", "deploy-key", value, { hostId: 999, conn: null });
    expect(where).toBe(secretDisplayPath("ava", "deploy-key"));
    const file = path.join(root, "ava", "secrets", "deploy-key");
    expect(fs.readFileSync(file, "utf-8")).toBe(value);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["deploy-key"]);
  });

  it("overwrites the same secret asked again", async () => {
    await writeIdentitySecret("ava", "token", "old", { hostId: 999, conn: null });
    await writeIdentitySecret("ava", "token", "new", { hostId: 999, conn: null });
    expect(fs.readFileSync(path.join(root, "ava", "secrets", "token"), "utf-8")).toBe("new");
    expect(fs.readdirSync(path.join(root, "ava", "secrets"))).toEqual(["token"]);
  });

  it("tightens a secrets folder that was left open", async () => {
    fs.mkdirSync(path.join(root, "ava", "secrets"), { mode: 0o755 });
    fs.chmodSync(path.join(root, "ava", "secrets"), 0o755);
    await writeIdentitySecret("ava", "token", "x", { hostId: 999, conn: null });
    expect(fs.statSync(path.join(root, "ava", "secrets")).mode & 0o777).toBe(0o700);
  });

  it("never writes for an agent that's gone or being archived", async () => {
    await expect(writeIdentitySecret("bob", "token", "x", { hostId: 999, conn: null })).rejects.toBeInstanceOf(IdentityGoneError);
    expect(fs.existsSync(path.join(root, "bob"))).toBe(false);
    fs.writeFileSync(path.join(root, "ava", ".archiving"), "");
    await expect(writeIdentitySecret("ava", "token", "x", { hostId: 999, conn: null })).rejects.toBeInstanceOf(IdentityBeingArchivedError);
    expect(fs.existsSync(path.join(root, "ava", "secrets"))).toBe(false);
  });

  it("refuses bad names, empty and oversized secrets", async () => {
    const o = { hostId: 999, conn: null };
    await expect(writeIdentitySecret("../x", "t", "x", o)).rejects.toThrow(/identityKey/);
    await expect(writeIdentitySecret("ava", "../t", "x", o)).rejects.toThrow(/slug/);
    await expect(writeIdentitySecret("ava", "t", "", o)).rejects.toThrow(/empty/);
    await expect(writeIdentitySecret("ava", "t", "x".repeat(MAX_SECRET_BYTES + 1), o)).rejects.toThrow(/too large/);
  });
});

describe("writeIdentitySecret — another machine", () => {
  function mockConn() {
    const calls: string[] = [];
    let written = Buffer.alloc(0);
    const sftp = {
      open: vi.fn((p: string, flags: string, attrs: { mode: number }, cb: (e: Error | null, h: Buffer) => void) => {
        calls.push(`open ${p} ${flags} ${attrs.mode.toString(8)}`);
        cb(null, Buffer.from("h"));
      }),
      write: vi.fn((_h: Buffer, buf: Buffer, off: number, len: number, pos: number, cb: (e: Error | null) => void) => {
        const next = Buffer.alloc(Math.max(written.length, pos + len));
        written.copy(next);
        buf.copy(next, pos, off, off + len);
        written = next;
        cb(null);
      }),
      close: vi.fn((_h: Buffer, cb: (e: Error | null) => void) => cb(null)),
      ext_openssh_rename: vi.fn((a: string, b: string, cb: (e: Error | null) => void) => {
        calls.push(`rename ${a} -> ${b}`);
        cb(null);
      }),
      unlink: vi.fn((_p: string, cb: () => void) => cb()),
      end: vi.fn(),
    };
    const conn = { sftp: (cb: (e: Error | null, s: typeof sftp) => void) => cb(null, sftp) } as unknown as SSHClientType;
    return { conn, sftp, calls, written: () => written };
  }

  beforeEach(() => execCommand.mockReset());

  it("creates the file private under a temporary name, in chunks, then renames it into place", async () => {
    execCommand.mockResolvedValue("ok\n");
    const m = mockConn();
    const value = "k".repeat(40 * 1024) + "\nend";
    const where = await writeIdentitySecret("ava", "deploy-key", value, { hostId: 7, conn: m.conn });
    expect(where).toBe("~/fleet/identities/ava/secrets/deploy-key");
    expect(execCommand.mock.calls[0][1]).toContain("mkdir -m 700 'fleet/identities/ava/secrets'");
    expect(execCommand.mock.calls[0][1]).not.toContain("mkdir -p");
    expect(m.calls[0]).toMatch(/^open fleet\/identities\/ava\/secrets\/\.deploy-key\.[0-9a-f]+\.tmp wx 600$/);
    expect(m.calls[1]).toMatch(/-> fleet\/identities\/ava\/secrets\/deploy-key$/);
    expect(m.sftp.write.mock.calls.length).toBeGreaterThan(1);
    expect(m.written().toString("utf-8")).toBe(value);
    expect(m.sftp.end).toHaveBeenCalled();
  });

  it("says gone or archiving, and opens nothing", async () => {
    const m = mockConn();
    execCommand.mockResolvedValueOnce("gone\n");
    await expect(writeIdentitySecret("ava", "t", "x", { hostId: 7, conn: m.conn })).rejects.toBeInstanceOf(IdentityGoneError);
    execCommand.mockResolvedValueOnce("archiving\n");
    await expect(writeIdentitySecret("ava", "t", "x", { hostId: 7, conn: m.conn })).rejects.toBeInstanceOf(IdentityBeingArchivedError);
    expect(m.sftp.open).not.toHaveBeenCalled();
  });

  it("takes the secret back out when an archive was claimed during the write", async () => {
    execCommand.mockResolvedValueOnce("ok\n").mockResolvedValueOnce("archiving\n");
    const m = mockConn();
    await expect(writeIdentitySecret("ava", "t", "x", { hostId: 7, conn: m.conn })).rejects.toBeInstanceOf(IdentityBeingArchivedError);
    expect(execCommand.mock.calls[1][1]).toContain("rm -f 'fleet/identities/ava/secrets/t'");
  });

  it("cleans up the temporary file when the rename fails", async () => {
    execCommand.mockResolvedValue("ok\n");
    const m = mockConn();
    m.sftp.ext_openssh_rename.mockImplementationOnce((_a: string, _b: string, cb: (e: Error | null) => void) => cb(new Error("boom")));
    await expect(writeIdentitySecret("ava", "t", "x", { hostId: 7, conn: m.conn })).rejects.toThrow("boom");
    expect(m.sftp.unlink).toHaveBeenCalled();
  });
});
