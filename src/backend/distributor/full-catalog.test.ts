import { describe, expect, it } from "vitest";
import { combineCatalog, FULL_SUBSTRATE_CATALOG } from "./full-catalog";
import type { BundledCatalogEntry } from "./catalog";

describe("combineCatalog", () => {
  it("installs the skill sweep after every skill and stand-in row, service rows included", () => {
    expect(FULL_SUBSTRATE_CATALOG.at(-1)?.slug).toBe("skill-standins");
  });

  it("moves the sweep row behind rows appended after it", () => {
    const row = (slug: string): BundledCatalogEntry => ({
      slug,
      sourceKind: "bundled",
      bundledPath: `/app/${slug}`,
      installPath: `~/${slug}`,
      restartHook: null,
    });
    const out = combineCatalog([row("a"), row("skill-standins"), row("b")], [row("svc")], () => {});
    expect(out.map((r) => r.slug)).toEqual(["a", "b", "svc", "skill-standins"]);
  });
});
