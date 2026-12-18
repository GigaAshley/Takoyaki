/**
 * identity-secret-file.ts — shape-tray-secrets.
 *
 * Writes a secret the user typed into the answer tray onto the agent's
 * machine, so the secret itself never travels as a chat message: the agent
 * gets only the file's location. Files land in
 * `~/fleet/identities/<name>/secrets/<slug>` — the agent's own folder, outside
 * its workspace. The supervisor deletes the folder when the agent is archived.
 *
 * Every file is readable only by the machine's user from the moment it
 * exists: the folder is made 0700, the file is created 0600 under a temporary
 * name and renamed into place (never written open and tightened afterwards).
 * The same slug overwrites, so a re-asked secret replaces the old one.
 *
 * Nothing here logs the value — only the agent, slug and byte count.
 */
import path from "path";
import fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import type { Client as SSHClientType } from "ssh2";
type SFTPWrapper = import("ssh2").SFTPWrapper;

import { IDENTITY_KEY_RE, isLocalHostId, getLocalIdentitiesRoot } from "./identity-artifact-reader.js";
import { IdentityBeingArchivedError, IdentityGoneError } from "./per-identity-file.js";
import { execCommand } from "../ssh/tmux-helper.js";
import { sshLogger } from "../utils/logger.js";

export const SECRETS_DIR = "secrets";
/** A secret file's name: lowercase letters, digits, dashes and underscores. */
export const SECRET_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
/** Room for keys, certificates and settings files; anything bigger is refused. */
export const MAX_SECRET_BYTES = 64 * 1024;
const SFTP_CHUNK = 32 * 1024;
/** A remote write that stalls longer than this fails (nothing is sent). */
const REMOTE_WRITE_TIMEOUT_MS = 20_000;

/**
 * The file name for one question's secret: the ask's id, plus `__<n>` for the
 * question in a several-question ask. An id that had to be changed to be a
 * safe name gets a short hash of the original, so two different ids never
 * share a file; a safe id can't contain "__", so the question suffix can't
 * collide with another id either.
 */
export function secretSlug(askId: string, questionIndex: number, questionCount: number): string {
  const cleaned = askId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/_{2,}/g, "_")
    .replace(/^[-_]+/, "")
    .replace(/[-_]+$/, "")
    .slice(0, 60);
  const base = !cleaned ? `secret-${shortHash(askId)}` : cleaned === askId ? cleaned : `${cleaned}-${shortHash(askId)}`;
  return questionCount > 1 ? `${base}__${questionIndex + 1}` : base;
}

function shortHash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36).padStart(7, "0").slice(-7);
}

/** Where the agent finds the file, as it would type it. */
export function secretDisplayPath(name: string, slug: string): string {
  return `~/fleet/identities/${name}/${SECRETS_DIR}/${slug}`;
}

function shellSingleQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function assertValid(name: string, slug: string, value: string): Buffer {
  if (!IDENTITY_KEY_RE.test(name)) throw new Error(`invalid identityKey — must match ${IDENTITY_KEY_RE.source}`);
  if (!SECRET_SLUG_RE.test(slug)) throw new Error("invalid secret slug");
  const buf = Buffer.from(value, "utf-8");
  if (buf.byteLength === 0) throw new Error("empty secret");
  if (buf.byteLength > MAX_SECRET_BYTES) throw new Error("secret too large");
  return buf;
}

/**
 * Write one secret. Throws IdentityGoneError when the agent's folder doesn't
 * exist and IdentityBeingArchivedError when its archive is claimed — a secret
 * is never written into a folder that is going away. Returns the path the
 * agent is told.
 */
export async function writeIdentitySecret(
  name: string,
  slug: string,
  value: string,
  opts: { hostId: number; conn: SSHClientType | null },
): Promise<string> {
  const buf = assertValid(name, slug, value);
  const tmpName = `.${slug}.${randomBytes(6).toString("hex")}.tmp`;

  if (isLocalHostId(opts.hostId)) {
    const idDir = path.join(getLocalIdentitiesRoot(), name);
    const st = await fs.stat(idDir).catch(() => null);
    if (!st?.isDirectory()) throw new IdentityGoneError(name);
    if (await fs.stat(path.join(idDir, ".archiving")).then(() => true, () => false)) {
      throw new IdentityBeingArchivedError(name);
    }
    const dir = path.join(idDir, SECRETS_DIR);
    // Never recursive: if the agent's folder went away meanwhile this fails
    // rather than recreating it.
    await fs.mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
    await fs.chmod(dir, 0o700);
    const tmp = path.join(dir, tmpName);
    // "wx" + 0600: created private, and never over something already there.
    const fh = await fs.open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(buf);
    } catch (err) {
      await fh.close().catch(() => {});
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
    await fh.close();
    const final = path.join(dir, slug);
    try {
      await fs.rename(tmp, final);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
    // An archive claimed while this was written: take the secret back out.
    if (await fs.stat(path.join(idDir, ".archiving")).then(() => true, () => false)) {
      await fs.unlink(final).catch(() => {});
      throw new IdentityBeingArchivedError(name);
    }
    logWritten(opts.hostId, name, slug, buf.byteLength, "local");
    return secretDisplayPath(name, slug);
  }

  if (opts.conn === null) throw new Error("conn required for remote host");
  const idRel = `fleet/identities/${name}`;
  const dirRel = `${idRel}/${SECRETS_DIR}`;
  const probe = await execCommand(
    opts.conn,
    `if [ ! -d ${shellSingleQuote(idRel)} ]; then echo gone; ` +
      `elif [ -e ${shellSingleQuote(`${idRel}/.archiving`)} ]; then echo archiving; ` +
      `else { mkdir -m 700 ${shellSingleQuote(dirRel)} 2>/dev/null || [ -d ${shellSingleQuote(dirRel)} ]; } && chmod 700 ${shellSingleQuote(dirRel)} && echo ok; fi`,
  );
  const said = probe.trim();
  if (said === "gone") throw new IdentityGoneError(name);
  if (said === "archiving") throw new IdentityBeingArchivedError(name);
  if (said !== "ok") throw new Error("couldn't prepare the secrets folder");

  const conn = opts.conn;
  await withTimeout(writeRemote(conn, dirRel, tmpName, slug, buf), REMOTE_WRITE_TIMEOUT_MS, "the agent's machine stopped responding");
  // An archive claimed while this was written: take the secret back out.
  const after = await execCommand(
    conn,
    `if [ -e ${shellSingleQuote(`${idRel}/.archiving`)} ]; then rm -f ${shellSingleQuote(`${dirRel}/${slug}`)}; echo archiving; else echo ok; fi`,
  );
  if (after.trim() === "archiving") throw new IdentityBeingArchivedError(name);
  logWritten(opts.hostId, name, slug, buf.byteLength, "remote");
  return secretDisplayPath(name, slug);
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

async function writeRemote(conn: SSHClientType, dirRel: string, tmpName: string, slug: string, buf: Buffer): Promise<void> {
  const sftp: SFTPWrapper = await new Promise<SFTPWrapper>((resolve, reject) => {
    conn.sftp((err, s) => (err ? reject(err) : resolve(s)));
  });
  const tmp = `${dirRel}/${tmpName}`;
  try {
    await new Promise<void>((resolve, reject) => {
      // "wx" + mode 0600 on open: created private (the server's umask can only
      // narrow it), never written open and tightened afterwards.
      sftp.open(tmp, "wx", { mode: 0o600 }, (openErr, handle) => {
        if (openErr) return reject(openErr);
        const finish = (writeErr?: Error | null) =>
          sftp.close(handle, (closeErr) => {
            if (writeErr || closeErr) return reject(writeErr ?? closeErr);
            resolve();
          });
        // Chunked: one SFTP write packet carries at most ~32 KB.
        const writeFrom = (pos: number) => {
          if (pos >= buf.byteLength) return finish();
          const len = Math.min(SFTP_CHUNK, buf.byteLength - pos);
          sftp.write(handle, buf, pos, len, pos, (writeErr) => (writeErr ? finish(writeErr) : writeFrom(pos + len)));
        };
        writeFrom(0);
      });
    });
    await new Promise<void>((resolve, reject) => {
      sftp.ext_openssh_rename(tmp, `${dirRel}/${slug}`, (err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    await new Promise<void>((resolve) => sftp.unlink(tmp, () => resolve()));
    throw err;
  } finally {
    sftp.end();
  }
}

function logWritten(hostId: number, name: string, slug: string, bytes: number, branch: "local" | "remote"): void {
  sshLogger.info("identity-secret-file: secret written", {
    operation: "identity_secret_write",
    hostId,
    identityName: name,
    slug,
    bytes,
    branch,
  });
}
