import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { APP_PAGE_CSP } from "./app-page-policy.js";

// The backstop is sent from three places (the app server's page responses
// and both web-server configs); the email page's policy from two (its meta
// tag and both web-server configs). They must not drift apart.

const root = path.resolve(__dirname, "../../..");
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
const NGINX = ["docker/nginx.conf", "docker/nginx-https.conf"];

function locationBlock(conf: string, opener: string): string {
  const start = conf.indexOf(opener);
  expect(start, `${opener} block`).toBeGreaterThan(-1);
  return conf.slice(start, conf.indexOf("\n        }", start));
}

describe("app page backstop", () => {
  it("allows pictures, video, sound and fonts only from the app and inline data", () => {
    for (const kind of ["img-src", "media-src", "font-src"]) {
      expect(APP_PAGE_CSP.split("; ")).toContain(`${kind} 'self' data: blob:`);
    }
    expect(APP_PAGE_CSP).not.toMatch(/https?:|\*/);
  });

  it.each(NGINX)("%s sends the same policy for the page served from disk", (conf) => {
    const block = locationBlock(read(conf), "        location / {");
    expect(block).toContain(`add_header Content-Security-Policy "${APP_PAGE_CSP}" always;`);
  });

  it("the app server sends it with the main page", () => {
    const src = read("src/backend/database/database.ts");
    expect(src.match(/res\.setHeader\("Content-Security-Policy", APP_PAGE_CSP\)/g)).toHaveLength(2);
  });
});

describe("email page policy", () => {
  const meta = read("public/mail-frame/frame.html").match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1];

  it("allows no outside scripts and only this page's own script", () => {
    expect(meta).toContain("default-src 'none'");
    expect(meta).toContain("script-src 'self';");
  });

  it.each(NGINX)("%s sends the same policy as the page's meta tag", (conf) => {
    const block = locationBlock(read(conf), "        location ^~ /mail-frame/ {");
    expect(block).toContain(`add_header Content-Security-Policy "${meta}" always;`);
  });
});
