import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { APP_PAGE_CSP, APP_PAGE_DNS_PREFETCH } from "./app-page-policy.js";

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
    expect(block).toContain(`add_header X-DNS-Prefetch-Control ${APP_PAGE_DNS_PREFETCH} always;`);
  });

  it("the app server sends it with the main page", () => {
    const src = read("src/backend/database/database.ts");
    expect(src.match(/res\.setHeader\("Content-Security-Policy", APP_PAGE_CSP\)/g)).toHaveLength(2);
    expect(src.match(/res\.setHeader\("X-DNS-Prefetch-Control", APP_PAGE_DNS_PREFETCH\)/g)).toHaveLength(2);
  });
});

describe("email page policy", () => {
  const meta = read("public/mail-frame/frame.html").match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1];

  it("allows exactly the page's own script, by its hash", () => {
    const html = read("public/mail-frame/frame.html");
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    const hash = crypto.createHash("sha256").update(scripts[0][1]).digest("base64");
    expect(meta).toContain("default-src 'none'");
    expect(meta).toContain(`script-src 'sha256-${hash}';`);
  });

  it.each(NGINX)("%s sends the same policy as the page's meta tag", (conf) => {
    const block = locationBlock(read(conf), "        location ^~ /mail-frame/ {");
    expect(block).toContain(`add_header Content-Security-Policy "${meta}" always;`);
  });
});
