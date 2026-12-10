import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { landStreamedUpload, StreamedUploadError, __setClockForTest } from "./pretty-view-upload.js";

// One file landed from a byte stream (a new conversation's attachment, before
// its agent exists): same folder, naming and temp-then-rename as a
// conversation's uploads; a failure never leaves the temp file behind.

interface MockWriteStream extends EventEmitter {
  write: Mock;
  end: Mock;
  destroy: Mock;
  written: Buffer[];
}

function makeWriteStream(): MockWriteStream {
  const s = new EventEmitter() as MockWriteStream;
  s.written = [];
  s.write = vi.fn((buf: Buffer) => {
    s.written.push(Buffer.from(buf));
    return true;
  });
  s.end = vi.fn(() => queueMicrotask(() => s.emit("close")));
  s.destroy = vi.fn();
  return s;
}

function makeSftp(existing: string[] = []) {
  const paths = new Set(existing);
  const streams: Array<{ path: string; stream: MockWriteStream }> = [];
  const sftp = {
    paths,
    streams,
    realpath: vi.fn((_p: string, cb: (e: Error | null, r: string) => void) => queueMicrotask(() => cb(null, "/home/ash"))),
    stat: vi.fn((p: string, cb: (e: Error | null) => void) =>
      queueMicrotask(() => cb(paths.has(p) ? null : new Error("ENOENT"))),
    ),
    mkdir: vi.fn((p: string, cb: (e: Error | null) => void) => {
      paths.add(p);
      queueMicrotask(() => cb(null));
    }),
    createWriteStream: vi.fn((p: string) => {
      const stream = makeWriteStream();
      streams.push({ path: p, stream });
      return stream;
    }),
    rename: vi.fn((from: string, to: string, cb: (e: Error | null) => void) => {
      paths.delete(from);
      paths.add(to);
      queueMicrotask(() => cb(null));
    }),
    unlink: vi.fn((p: string, cb: (e: Error | null) => void) => {
      paths.delete(p);
      queueMicrotask(() => cb(null));
    }),
    end: vi.fn(),
  };
  return sftp;
}

function connFor(sftp: ReturnType<typeof makeSftp>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { sftp: vi.fn((cb: (e: Error | null, s: unknown) => void) => queueMicrotask(() => cb(null, sftp))) } as any;
}

describe("landStreamedUpload", () => {
  beforeEach(() => __setClockForTest(() => new Date(2026, 11, 10, 9, 5, 7)));
  afterEach(() => __setClockForTest(null));

  it("lands the bytes in the dated upload folder under the conversation naming, via a temp file", async () => {
    const sftp = makeSftp();
    const src = new PassThrough();
    const p = landStreamedUpload(connFor(sftp), { filename: "shot.png", size: 6, mimetype: "image/png" }, src);
    src.write(Buffer.from("abc"));
    src.end(Buffer.from("def"));
    const landed = await p;
    expect(landed).toEqual({
      landingPath: "/home/ash/pretty-view-uploads/2026-12-10/090507-shot.png",
      uploadTimestamp: "2026-12-10T09:05:07",
    });
    expect(sftp.streams).toHaveLength(1);
    expect(sftp.streams[0].path).toMatch(/\/2026-12-10\/\.090507-shot\.png\.[a-z0-9]+\.partial$/);
    expect(Buffer.concat(sftp.streams[0].stream.written).toString()).toBe("abcdef");
    expect(sftp.createWriteStream.mock.calls[0][1]).toEqual({ flags: "wx" });
    expect(sftp.paths.has(landed.landingPath)).toBe(true);
    expect(sftp.end).toHaveBeenCalled();
  });

  it("adds a suffix when the name is already taken, like a conversation's upload", async () => {
    const sftp = makeSftp([
      "/home/ash/pretty-view-uploads",
      "/home/ash/pretty-view-uploads/2026-12-10",
      "/home/ash/pretty-view-uploads/2026-12-10/090507-shot.png",
    ]);
    const src = new PassThrough();
    const p = landStreamedUpload(connFor(sftp), { filename: "shot.png", size: 1, mimetype: "image/png" }, src);
    src.end(Buffer.from("x"));
    expect((await p).landingPath).toBe("/home/ash/pretty-view-uploads/2026-12-10/090507-shot-2.png");
  });

  it("refuses a bad name or an oversize file before touching the machine", async () => {
    const sftp = makeSftp();
    await expect(
      landStreamedUpload(connFor(sftp), { filename: "../etc", size: 1, mimetype: "x" }, new PassThrough()),
    ).rejects.toMatchObject({ reason: "invalid_filename" });
    await expect(
      landStreamedUpload(connFor(sftp), { filename: "big.bin", size: 501 * 1024 * 1024, mimetype: "x" }, new PassThrough()),
    ).rejects.toMatchObject({ reason: "per_file_size_overflow" });
    expect(sftp.createWriteStream).not.toHaveBeenCalled();
  });

  it("fails and removes the temp file when fewer bytes arrive than declared", async () => {
    const sftp = makeSftp();
    const src = new PassThrough();
    const p = landStreamedUpload(connFor(sftp), { filename: "a.txt", size: 10, mimetype: "text/plain" }, src);
    src.end(Buffer.from("short"));
    await expect(p).rejects.toBeInstanceOf(StreamedUploadError);
    await expect(p).rejects.toMatchObject({ reason: "size_mismatch" });
    expect(sftp.unlink).toHaveBeenCalledWith(expect.stringMatching(/\.partial$/), expect.any(Function));
    expect(sftp.rename).not.toHaveBeenCalled();
    expect(sftp.end).toHaveBeenCalled();
  });

  it("fails on more bytes than declared", async () => {
    const sftp = makeSftp();
    const src = new PassThrough();
    const p = landStreamedUpload(connFor(sftp), { filename: "a.txt", size: 2, mimetype: "text/plain" }, src);
    src.end(Buffer.from("toolong"));
    await expect(p).rejects.toMatchObject({ reason: "size_overflow" });
    expect(sftp.rename).not.toHaveBeenCalled();
  });

  it("fails when the browser goes away mid-upload", async () => {
    const sftp = makeSftp();
    const src = new PassThrough();
    const p = landStreamedUpload(connFor(sftp), { filename: "a.txt", size: 10, mimetype: "text/plain" }, src);
    src.write(Buffer.from("abc"));
    await new Promise((r) => setTimeout(r, 5));
    src.destroy();
    await expect(p).rejects.toMatchObject({ reason: "client_gone" });
    expect(sftp.unlink).toHaveBeenCalled();
  });

  it("fails when the browser stops sending for the idle limit", async () => {
    const sftp = makeSftp();
    const src = new PassThrough();
    const p = landStreamedUpload(connFor(sftp), { filename: "a.txt", size: 10, mimetype: "text/plain" }, src, { idleMs: 30 });
    src.write(Buffer.from("abc"));
    await expect(p).rejects.toMatchObject({ reason: "idle_timeout" });
    expect(sftp.unlink).toHaveBeenCalled();
    expect(sftp.rename).not.toHaveBeenCalled();
  });

  it("a slow machine (backpressure) doesn't count as the browser going quiet", async () => {
    const sftp = makeSftp();
    const src = new PassThrough();
    const p = landStreamedUpload(connFor(sftp), { filename: "a.txt", size: 6, mimetype: "text/plain" }, src, { idleMs: 30 });
    await new Promise((r) => setTimeout(r, 5));
    const stream = sftp.streams[0].stream;
    stream.write.mockImplementationOnce((buf: Buffer) => {
      stream.written.push(Buffer.from(buf));
      return false;
    });
    src.write(Buffer.from("abc"));
    await new Promise((r) => setTimeout(r, 80));
    stream.emit("drain");
    src.end(Buffer.from("def"));
    await expect(p).resolves.toMatchObject({ uploadTimestamp: "2026-12-10T09:05:07" });
  });
});
