import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

// Claim words the packaged function does not back, plus words public copy must not use.
const REMOVED_CLAIMS = [
  "Pathmaker", "Kibo-encrypted", "Maker-Checker", "Anchor-class", "submit metrics", "manage monitors", "mirror their state", "monitor.state_changed", "audit-trailed", "rate budget",
];
const BANNED = ["coming soon", "product", "honest", "W" + "2", "W" + "6", "§", "cem" + "ent", "SM" + "/PM", "broad" + "cast"];

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const openapi = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
const listing = manifest.listing as unknown as { tagline?: string; description?: string; keywords?: string[]; categories_secondary?: string[]; documentation_url?: string };

const freeText: Record<string, string> = {
  "manifest.description": manifest.description,
  "listing.tagline": listing.tagline ?? "",
  "listing.description": listing.description ?? "",
  "listing.keywords": (listing.keywords ?? []).join(" "),
  "listing.categories": (listing.categories_secondary ?? []).join(" "),
  "feature_flags": (manifest.feature_flags ?? []).map((f) => f.description).join("\n"),
  "package.description": pkg.description,
  "openapi.yaml": openapi,
};

describe("public listing states only what the extension serves", () => {
  test("tagline is at most 64 characters", () => {
    expect((listing.tagline ?? "x".repeat(999)).length).toBeLessThanOrEqual(64);
  });

  test("the listing uses the current field name and not the retired one", () => {
    expect(Object.keys(listing)).not.toContain("long_description");
    expect(listing.description?.length ?? 0).toBeGreaterThan(0);
  });

  test("documentation_url is the docs folder of the repository named by the manifest slug", () => {
    expect(listing.documentation_url).toBe(`https://github.com/k9o-community/k9o-${manifest.slug}/docs/`);
  });

  for (const [where, text] of Object.entries(freeText)) {
    test(`${where}: no removed claim and no banned word`, () => {
      const lower = text.toLowerCase();
      for (const w of [...REMOVED_CLAIMS, ...BANNED]) expect([w, new RegExp(`(?<![\\w-])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`).test(lower)]).toEqual([w, false]);
    });
  }

  test("every openapi operation except the sync status route says no handler is registered", () => {
    const served = new Set(["/sync/status"]);
    const blocks = openapi.split(/\n(?=  \/)/).slice(1);
    expect(blocks.length).toBeGreaterThan(2);
    for (const b of blocks) {
      const path = b.slice(2, b.indexOf(":"));
      if (served.has(path)) expect(b).not.toContain("No handler is registered for this operation.");
      else expect([path, b.includes("No handler is registered for this operation.")]).toEqual([path, true]);
    }
  });

  test("no openapi text uses the old status phrase", () => {
    expect(openapi.toLowerCase()).not.toContain("not served");
  });

  test("the listing long text describes what the extension does today, with no status language", () => {
    const text = (listing.description ?? "").toLowerCase();
    for (const w of ["not served", "this release", "later release", "coming soon"]) expect([w, text.includes(w)]).toEqual([w, false]);
    expect(/\byet\b/.test(text)).toBe(false);
  });

  test("versions agree across manifest and package", () => {
    expect(pkg.version).toBe(manifest.version);
  });
});
