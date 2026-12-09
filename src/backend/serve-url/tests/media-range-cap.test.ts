import type http from "node:http";
import { describe, it, expect } from "vitest";
import { MEDIA_RANGE_CAP_BYTES, capMediaRange, cappedMediaRange } from "../media-range-cap.js";

const CAP = MEDIA_RANGE_CAP_BYTES;

describe("cappedMediaRange", () => {
  it("caps an open-ended video range to the cap", () => {
    expect(cappedMediaRange("bytes=100-", "video")).toBe(`bytes=100-${100 + CAP - 1}`);
    expect(cappedMediaRange("bytes=0-", "audio")).toBe(`bytes=0-${CAP - 1}`);
  });

  it("caps a bounded range larger than the cap (player asking to end of file)", () => {
    expect(cappedMediaRange("bytes=2235826176-3006134828", "video")).toBe(
      `bytes=2235826176-${2235826176 + CAP - 1}`,
    );
  });

  it("leaves a range at or under the cap alone", () => {
    expect(cappedMediaRange(`bytes=10-${10 + CAP - 1}`, "video")).toBeNull();
    expect(cappedMediaRange("bytes=2212823040-2212888575", "video")).toBeNull();
  });

  it("only touches media-element requests", () => {
    expect(cappedMediaRange("bytes=0-", "empty")).toBeNull();
    expect(cappedMediaRange("bytes=0-", "document")).toBeNull();
    expect(cappedMediaRange("bytes=0-", undefined)).toBeNull();
    expect(cappedMediaRange("bytes=0-", ["VIDEO"])).toBe(`bytes=0-${CAP - 1}`);
  });

  it("leaves suffix, multi-range, malformed and missing ranges alone", () => {
    expect(cappedMediaRange("bytes=-500", "video")).toBeNull();
    expect(cappedMediaRange("bytes=0-10,20-", "video")).toBeNull();
    expect(cappedMediaRange("items=0-", "video")).toBeNull();
    expect(cappedMediaRange("bytes=50-10", "video")).toBeNull();
    expect(cappedMediaRange(undefined, "video")).toBeNull();
  });
});

describe("capMediaRange (proxyReq step)", () => {
  const proxyReq = () => {
    const set: Array<[string, string]> = [];
    return { set, req: { setHeader: (n: string, v: string) => set.push([n, v]) } as unknown as http.ClientRequest };
  };

  it("rewrites the outbound Range for a video request", () => {
    const p = proxyReq();
    capMediaRange(p.req, { headers: { range: "bytes=5-", "sec-fetch-dest": "video" } } as unknown as http.IncomingMessage);
    expect(p.set).toEqual([["range", `bytes=5-${5 + CAP - 1}`]]);
  });

  it("does nothing for other requests or a request without headers", () => {
    const p = proxyReq();
    capMediaRange(p.req, { headers: { range: "bytes=5-" } } as unknown as http.IncomingMessage);
    capMediaRange(p.req, {} as unknown as http.IncomingMessage);
    expect(p.set).toEqual([]);
  });
});
