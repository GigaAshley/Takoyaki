/**
 * agent-services/distribution.ts — the substrate rows that push each
 * service's skill and scripts to hosts, built from the service folders.
 *
 *   services/<name>/skill/<path>  →  ~/fleet/skills/<name>/<path>
 *   (its stand-in)                →  ~/.claude/skills/<name>/SKILL.md
 *   services/<name>/bin/<file>    →  ~/.local/bin/<file>
 *
 * The distributor sweeps these alongside its hand-kept catalog, so a new
 * service's skill and wrapper reach hosts without touching the catalog.
 * Each row names its service: a machine the service is switched off for has
 * the files removed instead (distributor/full-catalog.ts).
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { BundledCatalogEntry } from "../distributor/catalog.js";
import { systemLogger } from "../utils/logger.js";
import { isHidden, type DiscoveredService } from "./registry.js";

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const entries = readdirSync(path.join(dir, rel), { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    );
    for (const e of entries) {
      if (isHidden(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) out.push(r);
    }
  };
  walk("");
  return out;
}

export function serviceCatalogRows(
  services: readonly DiscoveredService[],
  log: (message: string, context: Record<string, unknown>) => void = (m, c) =>
    systemLogger.error(m, undefined, c),
): BundledCatalogEntry[] {
  const rows: BundledCatalogEntry[] = [];
  for (const svc of services) {
    try {
      rows.push(...rowsFor(svc));
    } catch (err) {
      // Discovery already checked the folder; this only catches it changing
      // under us. Leave this service's files out, never the whole catalog.
      log(`agent-services: ${svc.def.name} skill and scripts not distributed`, {
        operation: "agent_services_rows_failed",
        service: svc.def.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return rows;
}

function rowsFor({ def, dir }: DiscoveredService): BundledCatalogEntry[] {
  const rows: BundledCatalogEntry[] = [];
  const skillDir = path.join(dir, "skill");
  if (existsSync(skillDir)) {
    const files = filesUnder(skillDir);
    // SKILL.md first, then its companions.
    files.sort((a, b) => Number(b === "SKILL.md") - Number(a === "SKILL.md"));
    for (const rel of files) {
      rows.push({
        slug:
          rel === "SKILL.md"
            ? `${def.name}-skill`
            : `${def.name}-skill-${rel.replace(/[^A-Za-z0-9]+/g, "-")}`,
        sourceKind: "bundled",
        service: def.name,
        bundledPath: path.join(skillDir, rel),
        installPath: `~/fleet/skills/${def.name}/${rel}`,
        restartHook: null,
      });
    }
    // The stand-in goes after the real files, so they land first.
    if (files.includes("SKILL.md")) {
      rows.push({
        slug: `${def.name}-skill-standin`,
        sourceKind: "bundled",
        service: def.name,
        bundledPath: path.join(skillDir, "SKILL.md"),
        installPath: `~/.claude/skills/${def.name}/SKILL.md`,
        standin: def.name,
        restartHook: null,
      });
    }
  }
  const binDir = path.join(dir, "bin");
  if (existsSync(binDir)) {
    for (const file of filesUnder(binDir)) {
      rows.push({
        slug: `${file}-helper`,
        sourceKind: "bundled",
        service: def.name,
        bundledPath: path.join(binDir, file),
        installPath: `~/.local/bin/${file}`,
        restartHook: null,
      });
    }
  }
  return rows;
}
