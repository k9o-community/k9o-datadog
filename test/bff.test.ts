import { describe, expect, test } from "bun:test";
import { createExtensionClient } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { SYNC_STATE_COLUMNS, SYNC_STATUS_PATH, makeBffHandlers, registerBff, type BffTables } from "../src/bff.ts";

const CTX = { client: { pluginToken: "tok_CANARY_PLUGIN_TOKEN", baseUrl: "http://x", projectId: "p", projectSlug: "p" } } as never;

/** A tables stub that honours the filter and `select`, like the gateway does. */
function stub(data: Record<string, Array<Record<string, unknown>>>, seen: Array<{ table: string; select?: string[] }> = []) {
  const tables: BffTables = {
    async query(name, filter, opts) {
      seen.push({ table: name, ...(opts?.select ? { select: opts.select } : {}) });
      let rows = (data[name] ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      if (opts?.select) rows = rows.map((r) => Object.fromEntries(opts.select!.map((k) => [k, r[k]])));
      return { rows, cursor: null };
    },
  };
  return tables;
}

const CANARY = "dd_CANARY_API_KEY_9f3a";

const seed = () => ({
  datadog_sync_state: [
    {
      site: "us1",
      installed_at: "2026-10-01T09:00:00Z",
      last_event_id: "evt_1",
      last_event_at: "2026-11-05T10:00:00Z",
      last_health_check: "2026-11-05T11:00:00Z",
      last_monitor_sync_at: "2026-11-05T11:30:00Z",
      lag_monitors: 3,
      monitor_count: 42,
      last_error: null,
      api_key_cipher_ref: CANARY,
      app_key_cipher_ref: CANARY,
      api_key: CANARY,
      secret: CANARY,
    },
    { site: "eu1", installed_at: "2026-10-02T09:00:00Z", monitor_count: 7, lag_monitors: 0, last_error: "boom", api_key: CANARY },
  ],
});

function setup(data = seed(), seen: Array<{ table: string; select?: string[] }> = []) {
  const h = makeBffHandlers({ tablesFor: () => stub(data, seen) });
  const req = (over: Record<string, unknown>) =>
    ({ path: SYNC_STATUS_PATH, params: {}, method: "GET", query: {}, headers: {}, body: null, ...over }) as never;
  return { h, req };
}

describe("sync status", () => {
  test("found: page shape from the site's own row, times as epoch seconds", async () => {
    const { h, req } = setup();
    const r = await h.status(req({ query: { account_id: "us1" } }), CTX);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      site: "us1",
      installed_at: Date.parse("2026-10-01T09:00:00Z") / 1000,
      last_event_at: Date.parse("2026-11-05T10:00:00Z") / 1000,
      last_health_check_at: Date.parse("2026-11-05T11:00:00Z") / 1000,
      last_monitor_sync_at: Date.parse("2026-11-05T11:30:00Z") / 1000,
      last_sync_failed: false,
      monitor_count: 42,
      lag_monitors: 3,
    });
  });

  test("allowlist: a canary key or token on the row never appears in the response, and is never selected", async () => {
    const seen: Array<{ table: string; select?: string[] }> = [];
    const { h, req } = setup(seed(), seen);
    for (const site of ["us1", "eu1"]) {
      const r = await h.status(req({ query: { account_id: site } }), CTX);
      const text = JSON.stringify(r);
      expect(text).not.toContain(CANARY);
      expect(text).not.toContain("tok_CANARY_PLUGIN_TOKEN");
      expect(text).not.toContain("last_event_id");
      expect(text).not.toContain("cipher");
    }
    // every read names its columns, and only the allowlisted ones
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s.select).toEqual([...SYNC_STATE_COLUMNS]);
  });

  test("a gateway that ignores select and returns the whole row still leaks nothing", async () => {
    const leaky: BffTables = { query: async () => ({ rows: seed().datadog_sync_state.slice(0, 1), cursor: null }) };
    const h = makeBffHandlers({ tablesFor: () => leaky });
    const r = await h.status({ query: { account_id: "us1" } } as never, CTX);
    expect(JSON.stringify(r)).not.toContain(CANARY);
    expect(Object.keys(r.body as object).sort()).toEqual(
      ["installed_at", "lag_monitors", "last_event_at", "last_health_check_at", "last_monitor_sync_at", "last_sync_failed", "monitor_count", "site"].sort(),
    );
  });

  test("a gateway that ignores the filter does not show another site's row", async () => {
    const wrong: BffTables = { query: async () => ({ rows: seed().datadog_sync_state.slice(1), cursor: null }) };
    const h = makeBffHandlers({ tablesFor: () => wrong });
    const r = await h.status({ query: { account_id: "us1" } } as never, CTX);
    expect(r.status).toBe(404);
  });

  test("a failed last sync is a flag; the error text never leaves", async () => {
    const data = seed();
    data.datadog_sync_state[0]!["last_error"] = "request failed: key dd_CANARY_SECRET rejected for monitor 'orders-latency'";
    const { h, req } = setup(data);
    const bad = await h.status(req({ query: { account_id: "us1" } }), CTX);
    expect((bad.body as { last_sync_failed: boolean }).last_sync_failed).toBe(true);
    expect(JSON.stringify(bad.body)).not.toContain("CANARY");
    expect(JSON.stringify(bad.body)).not.toContain("orders-latency");
    const ok = await h.status(req({ query: { account_id: "eu1" } }), CTX);
    expect((ok.body as { last_sync_failed: boolean }).last_sync_failed).toBe(true); // eu1 seeds last_error "boom"
    const clean = seed();
    clean.datadog_sync_state[0]!["last_error"] = null;
    const c = setup(clean);
    expect(((await c.h.status(c.req({ query: { account_id: "us1" } }), CTX)).body as { last_sync_failed: boolean }).last_sync_failed).toBe(false);
  });

  test("missing account_id is 400, unknown site is 404", async () => {
    const { h, req } = setup();
    expect((await h.status(req({ query: {} }), CTX)).status).toBe(400);
    expect((await h.status(req({ query: { account_id: "  " } }), CTX)).status).toBe(400);
    const r = await h.status(req({ query: { account_id: "ap1" } }), CTX);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ code: "not_found", message: "No Datadog site with that id is connected." });
  });

  test("account_id may arrive as an array (first value wins)", async () => {
    const { h, req } = setup();
    const r = await h.status(req({ query: { account_id: ["eu1", "us1"] } }), CTX);
    expect((r.body as { site: string }).site).toBe("eu1");
  });
});

describe("registration", () => {
  test("registers exactly the manifest's declared endpoint paths", () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "datadog");
    const declared = manifest.external_endpoints ?? [];
    expect([...bff.registeredPaths()].sort()).toEqual(declared.map((e) => e.path).sort());
    expect(declared.map((e) => e.path)).toEqual([SYNC_STATUS_PATH]);
    for (const e of declared) expect(e.auth).toBe("operator-jwt");
  });
});

describe("manifest and openapi agree", () => {
  const spec = require("node:fs").readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8") as string;

  test("every external endpoint is a path with that method in openapi.yaml", () => {
    for (const e of manifest.external_endpoints ?? []) {
      const m = new RegExp(`^  ${e.path.replace(/[/{}]/g, "\\$&")}:\\n    ${e.method.toLowerCase()}:`, "m");
      expect(spec).toMatch(m);
    }
  });

  test("no declared endpoint is a vendor-calling route", () => {
    const paths = (manifest.external_endpoints ?? []).map((e) => e.path);
    for (const p of paths) expect(p).not.toMatch(/trigger|install|rotate|submit|search|monitors|mute/);
  });

  test("feature_flags are boolean-only declarations with the closed key set", () => {
    const flags = (manifest as unknown as { feature_flags: Array<Record<string, unknown>> }).feature_flags;
    for (const f of flags) {
      expect(Object.keys(f).sort()).toEqual(["default", "description", "key", "scope"]);
      expect(typeof f["default"]).toBe("boolean");
    }
  });

  test("the console surface serves the iframe and a function is declared", () => {
    const c = manifest.surfaces?.console as unknown as Record<string, unknown>;
    expect(c["iframe_path"]).toBe("iframe/console/index.html");
    expect(manifest.surfaces?.runtime_api?.function).toBe("host");
    expect(manifest.surfaces?.background_logic?.functions?.map((f) => f.name)).toEqual(["host"]);
    expect((manifest as unknown as Record<string, unknown>)["webhookIngress"]).toBeUndefined();
  });
});
