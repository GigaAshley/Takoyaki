import { describe, it, expect, vi, beforeEach } from "vitest";
import { PassThrough } from "node:stream";
import type { Request, Response } from "express";
import { StreamedUploadError } from "../../ssh/pretty-view-upload.js";
import { readFileSync } from "node:fs";
import {
  BIRTH_ATTACHMENT_CONTENT_TYPE,
  BIRTH_ATTACHMENT_REQUEST_TIMEOUT_MS,
  MAX_UPLOADS_PER_USER,
  __resetInFlightForTest,
  makeBirthAttachmentHandler,
  type BirthAttachmentDeps,
} from "./identity-birth-attachment.js";

function makeReq(query: Record<string, string>, contentType = BIRTH_ATTACHMENT_CONTENT_TYPE) {
  const req = new PassThrough() as unknown as Request & { userId: string };
  Object.assign(req, {
    query,
    userId: "u1",
    is: (t: string) => (contentType === t ? t : false),
  });
  return req;
}

function makeRes() {
  const finishers: Array<() => void> = [];
  const res = {
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) {
      res.headers[k] = v;
    },
    once(ev: string, fn: () => void) {
      if (ev === "finish") finishers.push(fn);
      return res;
    },
    statusCode: 200,
    body: undefined as unknown,
    headersSent: false,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(b: unknown) {
      res.body = b;
      res.headersSent = true;
      finishers.forEach((f) => f());
      return res;
    },
  };
  return res;
}

function deps(over: Partial<BirthAttachmentDeps> = {}): BirthAttachmentDeps {
  return {
    resolveHostById: vi.fn(async () => ({ id: 7 })) as unknown as BirthAttachmentDeps["resolveHostById"],
    connectOneShot: vi.fn(async () => ({ end: vi.fn() })) as unknown as BirthAttachmentDeps["connectOneShot"],
    landStreamedUpload: vi.fn(async () => ({
      landingPath: "/home/u/pretty-view-uploads/2026-12-10/090507-a.png",
      uploadTimestamp: "2026-12-10T09:05:07",
    })) as unknown as BirthAttachmentDeps["landStreamedUpload"],
    ...over,
  };
}

const q = { hostId: "7", filename: "a.png", size: "3", mimetype: "image/png" };

describe("POST /identities/birth/attachment", () => {
  beforeEach(() => __resetInFlightForTest());

  it("lands the file on the caller's machine and says where", async () => {
    const d = deps();
    const res = makeRes();
    const req = makeReq(q);
    await makeBirthAttachmentHandler(d)(req, res as unknown as Response);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      filename: "a.png",
      size: 3,
      mimetype: "image/png",
      landingPath: "/home/u/pretty-view-uploads/2026-12-10/090507-a.png",
      uploadTimestamp: "2026-12-10T09:05:07",
    });
    expect(d.resolveHostById).toHaveBeenCalledWith(7, "u1");
    expect(d.landStreamedUpload).toHaveBeenCalledWith(expect.anything(), { filename: "a.png", size: 3, mimetype: "image/png" }, req);
  });

  it("refuses a machine the caller doesn't have", async () => {
    const d = deps({ resolveHostById: vi.fn(async () => null) as unknown as BirthAttachmentDeps["resolveHostById"] });
    const res = makeRes();
    await makeBirthAttachmentHandler(d)(makeReq(q), res as unknown as Response);
    expect(res.statusCode).toBe(404);
    expect(d.connectOneShot).not.toHaveBeenCalled();
  });

  it("refuses any other body type, so nothing app-wide buffers the bytes", async () => {
    const res = makeRes();
    await makeBirthAttachmentHandler(deps())(makeReq(q, "application/octet-stream"), res as unknown as Response);
    expect(res.statusCode).toBe(415);
  });

  it("refuses a malformed query", async () => {
    const res = makeRes();
    await makeBirthAttachmentHandler(deps())(makeReq({ ...q, hostId: "x" }), res as unknown as Response);
    expect(res.statusCode).toBe(400);
  });

  it("passes the upload's refusal back with its reason", async () => {
    const d = deps({
      landStreamedUpload: vi.fn(async () => {
        throw new StreamedUploadError("per_file_size_overflow", "too big");
      }) as unknown as BirthAttachmentDeps["landStreamedUpload"],
    });
    const res = makeRes();
    await makeBirthAttachmentHandler(d)(makeReq(q), res as unknown as Response);
    expect(res.statusCode).toBe(413);
    expect(res.body).toMatchObject({ error: "per_file_size_overflow" });
  });

  it("says the machine couldn't be reached when connecting fails", async () => {
    const d = deps({
      connectOneShot: vi.fn(async () => Promise.reject(new Error("timeout"))) as unknown as BirthAttachmentDeps["connectOneShot"],
    });
    const res = makeRes();
    await makeBirthAttachmentHandler(d)(makeReq(q), res as unknown as Response);
    expect(res.statusCode).toBe(502);
    expect(res.body).toMatchObject({ error: "sftp_error" });
  });

  it("answers nobody when the browser went away", async () => {
    const d = deps({
      landStreamedUpload: vi.fn(async () => {
        throw new StreamedUploadError("client_gone", "gone");
      }) as unknown as BirthAttachmentDeps["landStreamedUpload"],
    });
    const res = makeRes();
    await makeBirthAttachmentHandler(d)(makeReq(q), res as unknown as Response);
    expect(res.body).toBeUndefined();
  });

  it("a refusal closes the connection so the browser stops sending", async () => {
    const d = deps({
      landStreamedUpload: vi.fn(async () => {
        throw new StreamedUploadError("size_overflow", "too many bytes");
      }) as unknown as BirthAttachmentDeps["landStreamedUpload"],
    });
    const res = makeRes();
    const req = makeReq(q);
    await makeBirthAttachmentHandler(d)(req, res as unknown as Response);
    expect(res.statusCode).toBe(400);
    expect(res.headers.Connection).toBe("close");
    expect((req as unknown as PassThrough).destroyed).toBe(true);
  });

  it("refuses more uploads at once than one user needs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const d = deps({
      landStreamedUpload: vi.fn(async () => {
        await gate;
        return { landingPath: "/x", uploadTimestamp: "t" };
      }) as unknown as BirthAttachmentDeps["landStreamedUpload"],
    });
    const handler = makeBirthAttachmentHandler(d);
    const running = Array.from({ length: MAX_UPLOADS_PER_USER }, () => handler(makeReq(q), makeRes() as unknown as Response));
    await new Promise((r) => setTimeout(r, 5));
    const extra = makeRes();
    await handler(makeReq(q), extra as unknown as Response);
    expect(extra.statusCode).toBe(429);
    release();
    await Promise.all(running);
    const after = makeRes();
    await handler(makeReq(q), after as unknown as Response);
    expect(after.statusCode).toBe(200);
  });

  it("the server's request limit outlasts nginx's 600s for this route, in both configs", () => {
    for (const f of ["docker/nginx.conf", "docker/nginx-https.conf"]) {
      const conf = readFileSync(f, "utf8");
      const block = conf.slice(conf.indexOf("location = /identities/birth/attachment"));
      const body = block.slice(0, block.indexOf("}"));
      expect(body).toContain("client_max_body_size 501M;");
      expect(body).toContain("proxy_request_buffering off;");
      const secs = Math.max(...[...body.matchAll(/_timeout (\d+)s;/g)].map((m) => Number(m[1])));
      expect(secs).toBe(600);
      expect(BIRTH_ATTACHMENT_REQUEST_TIMEOUT_MS).toBeGreaterThan(secs * 1000);
    }
  });
});
