import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const spec = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
const FORBIDDEN = ["then", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__proto__", "toJSON"];
const HTTP = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

// Minimal line-based reader: every `    <method>:` under a `  /path:` key of `paths:`.
function operations(): Array<{ route: string; operationId: string | null; method: string | null }> {
  const out: Array<{ route: string; operationId: string | null; method: string | null }> = [];
  let inPaths = false;
  let path = "";
  let cur: { route: string; operationId: string | null; method: string | null } | null = null;
  for (const line of spec.split("\n")) {
    if (/^\S/.test(line)) { inPaths = line.startsWith("paths:"); continue; }
    if (!inPaths) continue;
    const p = line.match(/^  (\/\S*):\s*$/);
    if (p) { path = p[1]!; cur = null; continue; }
    const m = line.match(/^    ([a-z]+):\s*$/);
    if (m && HTTP.has(m[1]!)) { cur = { route: `${m[1]!.toUpperCase()} ${path}`, operationId: null, method: null }; out.push(cur); continue; }
    if (!cur) continue;
    const id = line.match(/^      operationId:\s*(\S+)/);
    if (id) cur.operationId = id[1]!;
    const x = line.match(/^      x-k9o-method:\s*"?([^"\s]+)"?\s*$/);
    if (x) cur.method = x[1]!;
  }
  return out;
}

describe("x-k9o-method", () => {
  const ops = operations();

  test("the reader finds the operations", () => {
    expect(ops.length).toBeGreaterThan(0);
  });

  test("every operation declares x-k9o-method as <group>.<verb>", () => {
    for (const o of ops) {
      expect(o.method, `${o.route} (${o.operationId})`).not.toBeNull();
      expect(o.method!, o.route).toMatch(/^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/);
    }
  });

  test("no name is shared by two operations", () => {
    const names = ops.map((o) => o.method);
    expect(new Set(names).size).toBe(names.length);
  });

  test("no group or verb is a forbidden word", () => {
    for (const o of ops) for (const part of (o.method ?? "").split(".")) expect(FORBIDDEN).not.toContain(part);
  });
});
