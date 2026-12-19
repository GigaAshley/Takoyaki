/**
 * Phase 70 (branding-config): reads /etc/skynet/branding.json with per-file
 * fallback to /app/branding-defaults/ (bundled defaults COPYed into the image).
 *
 * Where the config lives:
 *   - Config JSON: /etc/skynet/branding.json  (bind-mounted read-only from host
 *     /opt/skynet/branding.json — D-01)
 *   - Asset dir:   /etc/skynet/branding/       (bind-mounted read-only from host
 *     /opt/skynet/branding/ — D-01)
 *   - Bundled defaults: /app/branding-defaults/ (Dockerfile COPY per D-11 —
 *     always present at runtime)
 *
 * Error handling contract:
 *   - Missing config file (ENOENT) → return bundled defaults (empty state
 *     is normal — no log; per D-14 a no-config deploy preserves current behavior).
 *   - Config file exceeds size cap (>256 KB) → sshLogger.error + return
 *     bundled defaults.
 *   - Other read error → sshLogger.error + return bundled defaults.
 *   - JSON parse error → sshLogger.error + return bundled defaults.
 *   - Shape-invalid parsed value → sshLogger.error + return bundled defaults.
 *   - This function never throws; all failure modes return the safe default.
 *
 * resolveAssetPath() implements per-file fallback per D-04:
 *   - If the requested asset exists under /etc/skynet/branding/ → serve override.
 *   - Else if it exists under /app/branding-defaults/ → serve bundled default.
 *   - Else return { source: "missing" }.
 *   - Path-containment guard (V5/V12): rejects any request that escapes the base
 *     directory via `..` — throws on escape (route wraps in try/catch → 400).
 *
 * Pure I/O: no Express, no SSH — safe to import from any context.
 */

import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { sshLogger } from "../utils/logger.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BrandingConfig = {
  appName: string;
  shortName: string;
  iconPath: string;
  wordmarkPath: string;
  faviconPath: string;
  pwaIcons: Array<{ src: string; sizes: string; type: string }>;
  // Phase 74 (avatar-style-through-branding-config) — required extended fields.
  // avatarDirectorSpec is the operator-authored aesthetic director prompt fed
  // to the chat drafter model at avatar-generation time (moved out of the
  // hardcoded ARCHETYPE_SYSTEM_PROMPT constant in identity-avatar-batch.ts).
  // Presence-enforcement (non-empty after trim) lives in the boot gate
  // (Plan 02 assert-boot.ts), NOT here — this loader stays never-throws per
  // the Phase 70 contract so `/api/branding` cannot crash at request time.
  // avatarGammaDefault is the post-generation gamma lift applied by
  // sharp.linear() — bundled default 0.7 matches the historical
  // applyGamma07() behavior baked into identity-avatar-batch.ts.
  avatarDirectorSpec: string;
  avatarGammaDefault: number;
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const BRANDING_CONFIG_FILENAME = "branding.json";

/** Byte cap: reject files >256KB — config file should be tiny. Matches
 * global-files-config-loader.ts L50. */
const MAX_CONFIG_BYTES = 256 * 1024;

/** Last-resort defaults if even /app/branding-defaults/branding.json is
 * missing at runtime (should never happen — Dockerfile COPYs it). Contents
 * must match docker/branding-defaults/branding.json exactly so a no-config
 * existing deploy preserves current behavior byte-for-byte (D-14). */
const HARDCODED_FALLBACK: BrandingConfig = {
  appName: "Takoyaki",
  shortName: "Takoyaki",
  iconPath: "/branding/icon.png",
  wordmarkPath: "/branding/wordmark.png",
  faviconPath: "/branding/favicon.svg",
  pwaIcons: [
    { src: "/branding/pwa-icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "/branding/pwa-icon-512.png", sizes: "512x512", type: "image/png" },
  ],
  // Phase 74: avatarDirectorSpec MUST be empty string here (INTENTIONAL —
  // per 74-CONTEXT.md § "Tempting-but-no" §1 + 74-RESEARCH.md § Pitfall 1).
  // A shipped default director spec would silently satisfy the Plan 02 boot
  // gate on no-config deployments — closing the whole point of the gate.
  // avatarGammaDefault=0.7 matches the historical applyGamma07() behavior.
  avatarDirectorSpec: "",
  avatarGammaDefault: 0.7,
};

// ---------------------------------------------------------------------------
// Path helpers (fixed absolute paths per D-01 / D-11)
// ---------------------------------------------------------------------------

export function getBrandingConfigPath(): string {
  // Config file lives INSIDE the branding directory so a single bind-mount
  // (see docker-compose.yml) covers both config + assets and there is no
  // file-vs-directory ambiguity for docker's create_host_path auto-init.
  return "/etc/skynet/branding/branding.json";
}

export function getBrandingAssetsDir(): string {
  return "/etc/skynet/branding";
}

export function getBundledDefaultsDir(): string {
  return "/app/branding-defaults";
}

// ---------------------------------------------------------------------------
// Bundled defaults (memoized)
// ---------------------------------------------------------------------------

let cachedBundledDefaults: BrandingConfig | null = null;

/**
 * Synchronously read the bundled defaults JSON on first call; memoize result.
 * The file is baked into the image at Dockerfile COPY time and never changes
 * at runtime, so caching is safe.
 */
export function getBundledDefaults(): BrandingConfig {
  if (cachedBundledDefaults !== null) {
    return cachedBundledDefaults;
  }
  const defaultsPath = path.join(
    getBundledDefaultsDir(),
    BRANDING_CONFIG_FILENAME,
  );
  try {
    const raw = readFileSync(defaultsPath, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (isValidBrandingShape(parsed)) {
      cachedBundledDefaults = parsed as BrandingConfig;
      return cachedBundledDefaults;
    }
    sshLogger.error("branding-config-loader: bundled defaults shape invalid", {
      operation: "branding_config_bundled_shape",
      error: "Bundled /app/branding-defaults/branding.json fails shape guard",
      path: defaultsPath,
    });
  } catch (err) {
    sshLogger.error("branding-config-loader: bundled defaults read error", {
      operation: "branding_config_bundled_read",
      error: err instanceof Error ? err.message : String(err),
      path: defaultsPath,
    });
  }
  // Last-resort hardcoded fallback — should never fire in practice.
  cachedBundledDefaults = HARDCODED_FALLBACK;
  return cachedBundledDefaults;
}

// ---------------------------------------------------------------------------
// Shape guard (inline typeof / Array.isArray — matches house style)
// ---------------------------------------------------------------------------

function isValidBrandingShape(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.appName !== "string") return false;
  if (typeof o.shortName !== "string") return false;
  if (typeof o.iconPath !== "string") return false;
  if (typeof o.wordmarkPath !== "string") return false;
  if (typeof o.faviconPath !== "string") return false;
  if (!Array.isArray(o.pwaIcons)) return false;
  for (const entry of o.pwaIcons as unknown[]) {
    if (typeof entry !== "object" || entry === null) return false;
    const e = entry as Record<string, unknown>;
    if (typeof e.src !== "string") return false;
    if (typeof e.sizes !== "string") return false;
    if (typeof e.type !== "string") return false;
  }
  // Phase 74: avatarDirectorSpec must be a string (empty allowed at loader
  // level — boot gate in assert-boot.ts enforces non-empty). avatarGammaDefault
  // must be a finite number — Number.isFinite() rejects NaN and Infinity too.
  if (typeof o.avatarDirectorSpec !== "string") return false;
  if (
    typeof o.avatarGammaDefault !== "number" ||
    !Number.isFinite(o.avatarGammaDefault)
  )
    return false;
  return true;
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

/**
 * Reads and parses /etc/skynet/branding.json. Returns bundled defaults on any
 * error (ENOENT, parse failure, shape invalid, oversized file) — never throws.
 */
export async function loadBrandingConfig(): Promise<BrandingConfig> {
  const configPath = getBrandingConfigPath();

  let raw: string;
  try {
    const stat = await fs.stat(configPath);
    if (stat.size > MAX_CONFIG_BYTES) {
      sshLogger.error("branding-config-loader: config file exceeds size cap", {
        operation: "branding_config_size",
        error: `Config file is ${stat.size} bytes (max ${MAX_CONFIG_BYTES}) — returning defaults`,
        path: configPath,
      });
      return getBundledDefaults();
    }
    raw = await fs.readFile(configPath, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      // Missing file is normal for deployments that don't override branding.
      return getBundledDefaults();
    }
    sshLogger.error("branding-config-loader: config file read error", {
      operation: "branding_config_read",
      error: err instanceof Error ? err.message : String(err),
      path: configPath,
    });
    return getBundledDefaults();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    sshLogger.error("branding-config-loader: JSON parse error", {
      operation: "branding_config_parse",
      error: err instanceof Error ? err.message : String(err),
      path: configPath,
    });
    return getBundledDefaults();
  }

  if (!isValidBrandingShape(parsed)) {
    sshLogger.error("branding-config-loader: unexpected config shape", {
      operation: "branding_config_shape",
      error: "Config does not have expected BrandingConfig shape",
      path: configPath,
    });
    return getBundledDefaults();
  }

  return withLocalPictures(
    withoutRetiredKeys(parsed as Record<string, unknown>) as BrandingConfig,
  );
}

/**
 * Branding pictures must be stored on the instance: a path on this server
 * ("/branding/icon.png"), never an outside address. The app page refuses
 * outside pictures, so an outside logo wouldn't show anyway; a setting that
 * still names one falls back to the default picture, with a warning, rather
 * than stopping the app.
 */
export function isLocalPicturePath(p: string): boolean {
  // Read it the way a browser does (surrounding spaces trimmed, tabs and
  // newlines dropped): no scheme ("https:", "data:"), not "//host/x", no
  // backslashes (read as slashes).
  const q = p.replace(/[\t\n\r]/g, "").trim();
  if (q === "" || /^[a-z][a-z0-9+.-]*:/i.test(q) || q.startsWith("//") || q.includes("\\")) return false;
  // And as the URL parser resolves it (it also drops leading control
  // characters): it must stay on this server.
  try {
    return new URL(p, "http://instance.invalid/").origin === "http://instance.invalid";
  } catch {
    return false;
  }
}

const PICTURE_KEYS = ["iconPath", "wordmarkPath", "faviconPath"] as const;
/** Settings already warned about — the config is read per request. */
const loggedOutsidePictures = new Set<string>();

function warnOutsidePicture(key: string): void {
  if (loggedOutsidePictures.has(key)) return;
  loggedOutsidePictures.add(key);
  sshLogger.warn("branding-config-loader: outside picture address ignored, using the default", {
    operation: "branding_config_outside_picture",
    key,
  });
}

function withLocalPictures(c: BrandingConfig): BrandingConfig {
  const defaults = getBundledDefaults();
  let out = c;
  for (const k of PICTURE_KEYS) {
    if (!isLocalPicturePath(out[k])) {
      warnOutsidePicture(k);
      out = { ...out, [k]: defaults[k] };
    }
  }
  if (!out.pwaIcons.every((i) => isLocalPicturePath(i.src))) {
    warnOutsidePicture("pwaIcons");
    out = { ...out, pwaIcons: defaults.pwaIcons };
  }
  return out;
}

/**
 * Keys an older branding.json may still carry that no longer mean anything.
 * wipIndicatorPath: the working indicator is the same orb on every
 * installation now — an old custom image setting is dropped, not an error.
 */
const RETIRED_KEYS = ["wipIndicatorPath"] as const;
/** Retired keys already logged — the config is read per request. */
const loggedRetiredKeys = new Set<string>();

function withoutRetiredKeys(o: Record<string, unknown>): Record<string, unknown> {
  if (!RETIRED_KEYS.some((k) => k in o)) return o;
  const rest = { ...o };
  for (const k of RETIRED_KEYS) {
    if (k in rest) {
      if (!loggedRetiredKeys.has(k)) {
        loggedRetiredKeys.add(k);
        sshLogger.info("branding-config-loader: ignoring retired key", { operation: "branding_config_retired_key", key: k });
      }
      delete rest[k];
    }
  }
  return rest;
}

// ---------------------------------------------------------------------------
// Asset resolver (per-file fallback per D-04)
// ---------------------------------------------------------------------------

/**
 * Given a requested filename (path segment after `/branding/`), resolves the
 * absolute filesystem path to serve.
 *
 * Steps:
 *   1. Strip leading `/`.
 *   2. Compute overridePath = path.resolve(brandingAssetsDir, sanitized) and
 *      verify containment (rejects `..` escape). Throws on escape — the
 *      route handler catches and returns 400.
 *   3. If overridePath exists → return { path, source: "override" }.
 *   4. Else compute defaultPath = path.resolve(bundledDefaultsDir, sanitized)
 *      + parallel containment check.
 *   5. If defaultPath exists → return { path, source: "default" }.
 *   6. Else return { path: "", source: "missing" }.
 *
 * Throws only on containment violation (path escape). All other failure modes
 * return { source: "missing" } — the route surfaces that as 404.
 */
export async function resolveAssetPath(
  requested: string,
): Promise<{ path: string; source: "override" | "default" | "missing" }> {
  const sanitized = requested.replace(/^\/+/, "");
  if (sanitized === "" || sanitized === "/") {
    return { path: "", source: "missing" };
  }

  // Override path check
  const overrideBase = getBrandingAssetsDir();
  const overridePath = path.resolve(overrideBase, sanitized);
  if (
    !overridePath.startsWith(overrideBase + path.sep) &&
    overridePath !== overrideBase
  ) {
    throw new Error("branding asset path escapes override base directory");
  }
  try {
    await fs.access(overridePath);
    return { path: overridePath, source: "override" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      sshLogger.error("branding-config-loader: override asset access error", {
        operation: "branding_asset_override_access",
        error: err instanceof Error ? err.message : String(err),
        path: overridePath,
      });
    }
  }

  // Bundled-default fallback
  const defaultBase = getBundledDefaultsDir();
  const defaultPath = path.resolve(defaultBase, sanitized);
  if (
    !defaultPath.startsWith(defaultBase + path.sep) &&
    defaultPath !== defaultBase
  ) {
    throw new Error("branding asset path escapes default base directory");
  }
  try {
    await fs.access(defaultPath);
    return { path: defaultPath, source: "default" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      sshLogger.error("branding-config-loader: default asset access error", {
        operation: "branding_asset_default_access",
        error: err instanceof Error ? err.message : String(err),
        path: defaultPath,
      });
    }
  }

  return { path: "", source: "missing" };
}
