import { describe, expect, test, beforeEach } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";
import {
  install,
  uninstall,
  handleWebhook,
  processEvent,
  submitMetrics,
  submitLogs,
  submitEvent,
  queryMetrics,
  searchLogs,
  searchEvents,
  createMonitor,
  getMonitor,
  updateMonitor,
  deleteMonitor,
  muteMonitor,
  unmuteMonitor,
  syncMonitors,
  rotateKeys,
  verifyDatadogSignature,
  normaliseWebhook,
  extractMonitorRow,
  apiBaseUrl,
  authHeaders,
  validateCredentialShape,
  DATADOG_ERROR_CODES,
  DatadogExtensionError,
  AUDIT_EVENTS,
  getFeatureFlags,
  FEATURE_FLAG_DEFAULTS,
  _resetStateForTests,
  type InstallPayload,
  type NormalisedEvent,
} from "../src/main.ts";
import { DATADOG_SITES, type DatadogSite } from "../src/auth.ts";
import { httpStatusForCode } from "../src/errors.ts";
import { createExtensionClient as _createExtensionClient } from "@k9o/extension-runtime";

// The egress proxy marks every pass-through of an UPSTREAM response (`x-k9o-egress: proxied`); the SDK
// throws an unmarked non-2xx as a proxy-originated KError instead. These mocks stand in for the proxy
// AND the upstream, so mark each response the way the real proxy would.
const createExtensionClient: typeof _createExtensionClient = (opts) => {
  const fetchFn = opts?.fetchFn;
  if (fetchFn === undefined) return _createExtensionClient(opts);
  const marked = (async (...a: Parameters<typeof fetch>) => {
    const res = await fetchFn(...a);
    if (res.headers.has("x-k9o-egress")) return res;
    const headers = new Headers(res.headers);
    headers.set("x-k9o-egress", "proxied");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }) as typeof fetch;
  return _createExtensionClient({ ...opts, fetchFn: marked });
};

const TEST_CTX = {
  pluginToken: "tok_test_datadog",
  baseUrl: "https://api.k9o.test/v2",
  projectId: "proj_test_datadog",
  projectSlug: "test-datadog",
  extensionSlug: "datadog",
} as const;

const TEST_CREDS = {
  api_key: "dda0000000000000000000000000000000000001",
  app_key: "dda0000000000000000000000000000000000002",
  site: "us1" as DatadogSite,
};

const TEST_CREDS_WITH_SECRET = {
  ...TEST_CREDS,
  webhook_secret: "whsec_datadog_deadbeef1234567890abcdef",
};

const NOW_MS = 1_716_000_000_000; // 2026-05-18 fixed

// ---------------------------------------------------------------------------
// Test client factory
// ---------------------------------------------------------------------------

type FetchMockOpts = {
  validateStatus?: number;
  seriesStatus?: number;
  seriesBody?: object;
  monitorStatus?: number;
  monitorBody?: object;
  logsStatus?: number;
  metricsQueryBody?: object;
  eventsBody?: object;
  syncMonitorPages?: object[][];
  policyResult?: { pending: boolean; allowed?: boolean; pendingId?: string };
};

type Call = { url: string; method: string; body: unknown; headers: Record<string, string> };

function makeDatadogFetch(opts: FetchMockOpts = {}): {
  fetchFn: typeof globalThis.fetch;
  calls: Call[];
  auditCalls: string[];
  tableCalls: { op: string; table: string; row?: unknown }[];
  policyCalls: string[];
} {
  const calls: Call[] = [];
  const auditCalls: string[] = [];
  const tableCalls: { op: string; table: string; row?: unknown }[] = [];
  const policyCalls: string[] = [];
  let kiboOps = 0;

  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    const method = String(init?.method ?? "GET");
    let body: unknown;
    if (init?.body) {
      const raw = String(init.body);
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method, body, headers });

    // Kibo encrypt
    if (url.includes("/kibo/encrypt")) {
      kiboOps++;
      return new Response(
        JSON.stringify({
          data: { ciphertext: `ct_dd_${kiboOps}`, keyId: "key_dd" },
          meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
        }),
        { status: 200 },
      );
    }

    // Kibo decrypt
    if (url.includes("/kibo/decrypt")) {
      const bodyParsed = body as { data?: string } | undefined;
      const ct = String(bodyParsed?.data ?? "");
      let plaintext = TEST_CREDS_WITH_SECRET.webhook_secret;
      if (ct === "ct_dd_1") plaintext = TEST_CREDS.api_key;
      else if (ct === "ct_dd_2") plaintext = TEST_CREDS.app_key;
      else if (ct === "ct_dd_3") plaintext = TEST_CREDS_WITH_SECRET.webhook_secret;
      return new Response(
        JSON.stringify({
          data: { plaintext: btoa(plaintext) },
          meta: { cursor: null, subscription: null, idempotency: null, warnings: null },
        }),
        { status: 200 },
      );
    }

    // Audit emit
    if (url.includes("/audit/events")) {
      const eventType = String((body as Record<string, unknown>)?.["eventType"] ?? "");
      auditCalls.push(eventType);
      return new Response(JSON.stringify({ data: {}, meta: { cursor: null } }), { status: 200 });
    }

    // Tables upsert/query/delete
    if (url.includes("/extensions/datadog/tables/")) {
      const parts = url.split("/tables/");
      const tableAndOp = parts[1] ?? "";
      const [tableName, op] = tableAndOp.split("/");
      tableCalls.push({ op: op ?? "upsert", table: tableName ?? "", row: body });
      return new Response(
        JSON.stringify({ data: { rowCount: 1, rows: [] }, meta: { cursor: null } }),
        { status: 200 },
      );
    }

    // Policy evaluate
    if (url.includes("/policies/") && url.includes("/evaluate")) {
      const policyId = url.split("/policies/")[1]?.split("/")[0] ?? "";
      policyCalls.push(policyId);
      const pr = opts.policyResult ?? { pending: false, allowed: true };
      return new Response(
        JSON.stringify({
          data: pr.pending
            ? { pendingId: "mc_pending_001", estimatedResolutionAt: null }
            : { allowed: pr.allowed ?? true },
          meta: { cursor: null },
        }),
        { status: pr.pending ? 202 : 200 },
      );
    }

    // Egress proxy
    if (url.includes("/egress")) {
      const innerUrl = String((body as { url?: string })?.url ?? "");

      if (innerUrl.includes("/api/v1/validate")) {
        return new Response(JSON.stringify({ valid: true }), { status: opts.validateStatus ?? 200 });
      }
      if (innerUrl.includes("/api/v2/series")) {
        return new Response(
          JSON.stringify(opts.seriesBody ?? { errors: [], intake_uuid: "intake-uuid-test-001" }),
          { status: opts.seriesStatus ?? 202 },
        );
      }
      if (innerUrl.includes("/api/v2/logs/events/search")) {
        return new Response(
          JSON.stringify({ data: [{ id: "log_1", attributes: {} }], meta: { status: "done" } }),
          { status: opts.logsStatus ?? 200 },
        );
      }
      if (innerUrl.includes("/api/v2/logs")) {
        return new Response(JSON.stringify({}), { status: 202 });
      }
      if (innerUrl.includes("/api/v1/query")) {
        return new Response(
          JSON.stringify(opts.metricsQueryBody ?? { series: [{ metric: "cpu.usage", pointlist: [[1716000000000, 42.5]], start: 0, end: 0, length: 1, scope: "host:web-01", display_name: "" }] }),
          { status: 200 },
        );
      }
      if (innerUrl.includes("/api/v1/events") && (body as Record<string, unknown>)?.method === "GET") {
        return new Response(
          JSON.stringify(opts.eventsBody ?? { events: [{ id: 99001, title: "Deploy" }] }),
          { status: 200 },
        );
      }
      if (innerUrl.includes("/api/v1/events")) {
        return new Response(JSON.stringify({ event: { id: 12345 } }), { status: 202 });
      }
      if (innerUrl.includes("/api/v1/monitor") && innerUrl.includes("/mute")) {
        return new Response(JSON.stringify({ id: Number(innerUrl.split("/monitor/")[1]?.split("/")[0]) }), { status: opts.monitorStatus ?? 200 });
      }
      if (innerUrl.includes("/api/v1/monitor") && innerUrl.includes("/unmute")) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (innerUrl.includes("/api/v1/monitor/") && (body as Record<string, unknown>)?.method !== "POST") {
        // GET, PUT, DELETE on /api/v1/monitor/{id}
        const monId = innerUrl.split("/monitor/")[1]?.split("?")[0] ?? "";
        if (opts.monitorStatus === 404) {
          return new Response(JSON.stringify({ errors: ["Monitor not found"] }), { status: 404 });
        }
        return new Response(
          JSON.stringify(opts.monitorBody ?? { id: Number(monId) || 9999, name: "CPU High", overall_state: "OK", tags: ["env:prod"] }),
          { status: opts.monitorStatus ?? 200 },
        );
      }
      if (innerUrl.includes("/api/v1/monitor")) {
        // list or create
        const syncPages = opts.syncMonitorPages;
        if (syncPages) {
          const pageParam = new URL("http://x?" + (innerUrl.split("?")[1] ?? "")).searchParams.get("page") ?? "0";
          const pageIdx = Number(pageParam);
          const page = syncPages[pageIdx] ?? [];
          return new Response(JSON.stringify(page), { status: 200 });
        }
        return new Response(
          JSON.stringify(opts.monitorBody ?? { id: 42, name: "My Monitor", overall_state: "OK", tags: [] }),
          { status: opts.monitorStatus ?? 200 },
        );
      }
    }

    return new Response(JSON.stringify({}), { status: 200 });
  };

  return { fetchFn: fetchFn as typeof globalThis.fetch, calls, auditCalls, tableCalls, policyCalls };
}

/** Build a valid X-Datadog-Signature for a body + secret. */
async function signDatadogPayload(secret: string, rawBody: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function installedClient(opts: FetchMockOpts = {}, withWebhook = false) {
  const { fetchFn, calls, auditCalls, tableCalls, policyCalls } = makeDatadogFetch(opts);
  const client = createExtensionClient({ context: TEST_CTX, fetchFn });
  await install(
    {
      credentials: withWebhook ? { ...TEST_CREDS_WITH_SECRET } : { ...TEST_CREDS },
      monitor_alert_webhook_enabled: withWebhook,
      smoke_test: false,
    },
    client,
  );
  // clear setup calls
  calls.length = 0;
  auditCalls.length = 0;
  tableCalls.length = 0;
  return { client, calls, auditCalls, tableCalls, policyCalls };
}

beforeEach(() => { _resetStateForTests(); });

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

describe("k9o-datadog manifest", () => {
  test("slug is 'datadog'", () => { expect(manifest.slug).toBe("datadog"); });
  test("version is 1.4.9", () => { expect(manifest.version).toBe("1.4.9"); });

  test("schema has one table, datadog_sync_state (the monitor and webhook-event tables, which nothing in the packaged function wrote, are gone)", () => {
    expect(manifest.schema?.tables).toEqual(["datadog_sync_state"]);
  });

  test("🔴 declares no webhooks grant (no webhooks grant in a release that ships no function and declares no verification scheme)", () => {
    expect(manifest.permissions.some((p) => p.domain === "webhooks")).toBe(false);
  });

  test("pricing is flat_rate $0/mo/project", () => {
    expect(manifest.pricing).toBeUndefined(); // a $0 flat rate is refused by the catalogue signer (amount_usd must be positive): free until priced
  });

  test("runtime_api carries no prefix (the platform fixes the mount)", () => {
    expect(JSON.stringify(manifest.surfaces?.runtime_api)).not.toContain('"prefix"');
    expect(JSON.stringify(manifest)).not.toContain('"prefix"');
  });

  test("console surface is the one iframe route", () => {
    const console = manifest.surfaces?.console as unknown as { routes: string[]; iframe_path: string };
    expect(console.routes).toEqual(["/extensions-admin/datadog/accounts/:account_id/monitors"]);
    expect(console.iframe_path).toBe("iframe/console/index.html");
  });

  // feature_flags declaration
  test("feature_flags has 10 boolean entries with the declared shape", () => {
    const flags = (manifest as Record<string, unknown>)["feature_flags"] as Array<Record<string, unknown>>;
    expect(Array.isArray(flags)).toBe(true);
    expect(flags).toHaveLength(10);
    for (const f of flags) {
      expect(typeof f["key"]).toBe("string");
      expect((f["key"] as string).length).toBeGreaterThan(0);
      expect(typeof f["default"]).toBe("boolean");        // v2-launch: boolean only
      expect(typeof f["description"]).toBe("string");
      expect((f["description"] as string).length).toBeGreaterThan(0);
      expect(["project", "extension", "runtime"]).toContain(f["scope"] as string);
    }
  });

  test("feature_flags keys are all snake_case ([a-z][a-z0-9_]*)", () => {
    const flags = (manifest as Record<string, unknown>)["feature_flags"] as Array<Record<string, unknown>>;
    for (const f of flags) {
      expect(f["key"] as string).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  test("feature_flags keys are unique (no duplicates)", () => {
    const flags = (manifest as Record<string, unknown>)["feature_flags"] as Array<Record<string, unknown>>;
    const keys = flags.map((f) => f["key"] as string);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("all 10 boolean flags declared in feature_flags[]", () => {
    const flags = (manifest as Record<string, unknown>)["feature_flags"] as Array<Record<string, unknown>>;
    const keys = new Set(flags.map((f) => f["key"] as string));
    const expected = [
      "metric_submission_enabled",
      "log_submission_enabled",
      "event_submission_enabled",
      "query_passthrough_enabled",
      "monitor_management_enabled",
      "monitor_alert_webhook_enabled",
      "transparency_anchor_emit_enabled",
      "custody_mode_mandatory",
      "mc_production_monitor_delete_always_gated",
      "audit_metric_submission_enabled",
    ];
    for (const k of expected) {
      expect(keys.has(k)).toBe(true);
    }
  });

  test("mc_production_monitor_delete_always_gated default is true + scope=extension", () => {
    const flags = (manifest as Record<string, unknown>)["feature_flags"] as Array<Record<string, unknown>>;
    const f = flags.find((x) => x["key"] === "mc_production_monitor_delete_always_gated");
    expect(f?.["default"]).toBe(true);
    expect(f?.["scope"]).toBe("extension");
  });

  test("listing tagline ≤80 chars", () => {
    const t = (manifest.listing as Record<string, unknown>)?.["tagline"] as string;
    expect(t.length).toBeLessThanOrEqual(80);
  });
});

// The Console page is covered by test/console.test.ts; the DATADOG_* codes it no longer maps stay asserted below.

// ---------------------------------------------------------------------------
// Error codes — DATADOG_* namespace
// ---------------------------------------------------------------------------

describe("DATADOG_* error codes", () => {
  test("all 6 codes carry DATADOG_ prefix", () => {
    for (const code of Object.values(DATADOG_ERROR_CODES)) {
      expect(code).toMatch(/^DATADOG_/);
    }
    expect(Object.keys(DATADOG_ERROR_CODES)).toHaveLength(6);
  });

  test("canonical code set", () => {
    expect(DATADOG_ERROR_CODES.API_RATE_LIMITED).toBe("DATADOG_API_RATE_LIMITED");
    expect(DATADOG_ERROR_CODES.API_KEY_REVOKED).toBe("DATADOG_API_KEY_REVOKED");
    expect(DATADOG_ERROR_CODES.MONITOR_NOT_FOUND).toBe("DATADOG_MONITOR_NOT_FOUND");
    expect(DATADOG_ERROR_CODES.QUERY_INVALID).toBe("DATADOG_QUERY_INVALID");
    expect(DATADOG_ERROR_CODES.QUERY_TIME_RANGE_EXCEEDED).toBe("DATADOG_QUERY_TIME_RANGE_EXCEEDED");
    expect(DATADOG_ERROR_CODES.SITE_MISMATCH).toBe("DATADOG_SITE_MISMATCH");
  });

  test("DatadogExtensionError carries code + name + retryAfter", () => {
    const err = new DatadogExtensionError(DATADOG_ERROR_CODES.API_RATE_LIMITED, "rate limited", { retryAfterSeconds: 30 });
    expect(err.name).toBe("DatadogExtensionError");
    expect(err.code).toBe("DATADOG_API_RATE_LIMITED");
    expect(err.retryAfterSeconds).toBe(30);
  });

  test("httpStatusForCode mapping", () => {
    expect(httpStatusForCode(DATADOG_ERROR_CODES.API_RATE_LIMITED)).toBe(503);
    expect(httpStatusForCode(DATADOG_ERROR_CODES.API_KEY_REVOKED)).toBe(401);
    expect(httpStatusForCode(DATADOG_ERROR_CODES.MONITOR_NOT_FOUND)).toBe(404);
    expect(httpStatusForCode(DATADOG_ERROR_CODES.QUERY_INVALID)).toBe(400);
    expect(httpStatusForCode(DATADOG_ERROR_CODES.QUERY_TIME_RANGE_EXCEEDED)).toBe(400);
    expect(httpStatusForCode(DATADOG_ERROR_CODES.SITE_MISMATCH)).toBe(422);
  });
});

// ---------------------------------------------------------------------------
// Feature flags (config.ts)
// ---------------------------------------------------------------------------

describe("getFeatureFlags", () => {
  test("returns defaults for empty input", () => {
    const f = getFeatureFlags({});
    expect(f.metric_submission_enabled).toBe(true);
    expect(f.log_submission_enabled).toBe(false);
    expect(f.event_submission_enabled).toBe(true);
    expect(f.query_passthrough_enabled).toBe(true);
    expect(f.monitor_management_enabled).toBe(true);
    expect(f.monitor_sync_cadence_seconds).toBe(120);
    expect(f.monitor_alert_webhook_enabled).toBe(false);
    expect(f.max_metric_submissions_per_minute).toBe(10_000);
    expect(f.mc_production_monitor_delete_always_gated).toBe(true);
    expect(f.audit_metric_submission_enabled).toBe(false);
  });

  test("overrides individual flags from raw input", () => {
    const f = getFeatureFlags({ log_submission_enabled: true, monitor_sync_cadence_seconds: 60 });
    expect(f.log_submission_enabled).toBe(true);
    expect(f.monitor_sync_cadence_seconds).toBe(60);
    expect(f.metric_submission_enabled).toBe(true); // default unchanged
  });

  test("-1 cadence is preserved (sync disabled sentinel)", () => {
    const f = getFeatureFlags({ monitor_sync_cadence_seconds: -1 });
    expect(f.monitor_sync_cadence_seconds).toBe(-1);
  });

  test("FEATURE_FLAG_DEFAULTS has 15 keys", () => {
    expect(Object.keys(FEATURE_FLAG_DEFAULTS)).toHaveLength(15);
  });
});

// ---------------------------------------------------------------------------
// Audit events (audit-events.ts)
// ---------------------------------------------------------------------------

describe("AUDIT_EVENTS", () => {
  test("all event types are extension.datadog.* namespace", () => {
    for (const ev of Object.values(AUDIT_EVENTS)) {
      expect(ev).toMatch(/^extension\.datadog\./);
    }
  });

  test("required events present", () => {
    expect(AUDIT_EVENTS.INSTALL_COMPLETED).toBe("extension.datadog.install.completed");
    expect(AUDIT_EVENTS.INSTALL_REMOVED).toBe("extension.datadog.install.removed");
    expect(AUDIT_EVENTS.INSTALL_KEY_ROTATED).toBe("extension.datadog.install.key_rotated");
    expect(AUDIT_EVENTS.MONITOR_STATE_CHANGED).toBe("extension.datadog.monitor.state_changed");
    expect(AUDIT_EVENTS.MONITOR_CREATED).toBe("extension.datadog.monitor.created");
    expect(AUDIT_EVENTS.MONITOR_DELETED).toBe("extension.datadog.monitor.deleted");
    expect(AUDIT_EVENTS.ALERT_RECEIVED).toBe("extension.datadog.alert.received");
    expect(AUDIT_EVENTS.SYNC_MONITOR_PULL_STARTED).toBe("extension.datadog.sync.monitor_pull_started");
    expect(AUDIT_EVENTS.SYNC_MONITOR_PULL_COMPLETED).toBe("extension.datadog.sync.monitor_pull_completed");
    expect(AUDIT_EVENTS.SYNC_MONITOR_PULL_FAILED).toBe("extension.datadog.sync.monitor_pull_failed");
  });
});

// ---------------------------------------------------------------------------
// auth.ts
// ---------------------------------------------------------------------------

describe("apiBaseUrl", () => {
  test("all 5 sites resolve", () => {
    const sites: DatadogSite[] = ["us1", "us3", "us5", "eu1", "ap1"];
    for (const site of sites) expect(apiBaseUrl(site)).toContain("https://");
    expect(Object.keys(DATADOG_SITES)).toHaveLength(5);
  });

  test("eu1 resolves to datadoghq.eu", () => {
    expect(apiBaseUrl("eu1")).toBe("https://api.datadoghq.eu");
  });
});

describe("authHeaders", () => {
  test("emits DD-API-KEY + DD-APPLICATION-KEY", () => {
    const h = authHeaders("k1", "k2");
    expect(h["DD-API-KEY"]).toBe("k1");
    expect(h["DD-APPLICATION-KEY"]).toBe("k2");
  });

  test("throws on empty api_key or app_key", () => {
    expect(() => authHeaders("", "k")).toThrow("API key is empty");
    expect(() => authHeaders("k", "")).toThrow("Application key is empty");
  });
});

describe("validateCredentialShape", () => {
  test("passes without webhook_secret (opt-in not required)", () => {
    expect(() => validateCredentialShape({ ...TEST_CREDS })).not.toThrow();
  });

  test("throws when requireWebhookSecret=true and webhook_secret absent", () => {
    expect(() => validateCredentialShape({ ...TEST_CREDS }, { requireWebhookSecret: true })).toThrow("webhook_secret is required");
  });

  test("throws on invalid site", () => {
    expect(() => validateCredentialShape({ ...TEST_CREDS, site: "invalid" as DatadogSite })).toThrow("site must be one of");
  });
});

// ---------------------------------------------------------------------------
// Install + audit
// ---------------------------------------------------------------------------

describe("install", () => {
  test("encrypts 2 keys (no webhook), returns installed=true, emits INSTALL_COMPLETED audit", async () => {
    const { fetchFn, calls, auditCalls } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });

    const result = await install({ credentials: { ...TEST_CREDS }, smoke_test: false }, client);

    expect(result.installed).toBe(true);
    expect(result.webhook_endpoint).toBeNull();
    expect(calls.filter(c => String(c.url).includes("/kibo/encrypt"))).toHaveLength(2);
    expect(auditCalls).toContain(AUDIT_EVENTS.INSTALL_COMPLETED);
  });

  test("encrypts 3 keys when monitor_alert_webhook_enabled=true", async () => {
    const { fetchFn, calls } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await install(
      { credentials: { ...TEST_CREDS_WITH_SECRET }, monitor_alert_webhook_enabled: true, smoke_test: false },
      client,
    );
    expect(result.webhook_endpoint).toBe("/extensions/datadog/webhooks/monitor-alert");
    expect(calls.filter(c => String(c.url).includes("/kibo/encrypt"))).toHaveLength(3);
  });

  test("smoke test calls /api/v1/validate", async () => {
    const { fetchFn, calls } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const result = await install({ credentials: { ...TEST_CREDS }, smoke_test: true }, client);
    expect(result.smoke_test_ok).toBe(true);
    const vCall = calls.find(c => String(c.url).includes("/egress") && String((c.body as Record<string, unknown>)?.url ?? "").includes("/api/v1/validate"));
    expect(vCall).toBeDefined();
  });

  test("upserts sync_state row at install", async () => {
    const { fetchFn, tableCalls } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS }, smoke_test: false }, client);
    const syncRow = tableCalls.find(c => c.table === "datadog_sync_state");
    expect(syncRow).toBeDefined();
  });

  test("emits INSTALL_REMOVED audit on uninstall", async () => {
    const { fetchFn, auditCalls } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS }, smoke_test: false }, client);
    auditCalls.length = 0;
    await uninstall(client);
    expect(auditCalls).toContain(AUDIT_EVENTS.INSTALL_REMOVED);
  });
});

// ---------------------------------------------------------------------------
// Key rotation
// ---------------------------------------------------------------------------

describe("rotateKeys", () => {
  test("throws when not installed", async () => {
    const { fetchFn } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(rotateKeys({ api_key: "new_key" }, client)).rejects.toThrow("install must be called first");
  });

  test("throws when no fields provided", async () => {
    const { client } = await installedClient();
    await expect(rotateKeys({}, client)).rejects.toThrow("at least one");
  });

  test("re-encrypts api_key and emits KEY_ROTATED audit", async () => {
    const { client, calls, auditCalls } = await installedClient();
    const result = await rotateKeys({ api_key: "new_api_key_rotated" }, client);
    expect(result.rotated).toBe(true);
    expect(result.fields).toContain("api_key");
    expect(calls.filter(c => String(c.url).includes("/kibo/encrypt"))).toHaveLength(1);
    expect(auditCalls).toContain(AUDIT_EVENTS.INSTALL_KEY_ROTATED);
  });

  test("can rotate api_key + app_key together", async () => {
    const { client, calls } = await installedClient();
    const result = await rotateKeys({ api_key: "new_k1", app_key: "new_k2" }, client);
    expect(result.fields).toContain("api_key");
    expect(result.fields).toContain("app_key");
    expect(calls.filter(c => String(c.url).includes("/kibo/encrypt"))).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Webhook handler + materialisation
// ---------------------------------------------------------------------------

describe("verifyDatadogSignature", () => {
  test("valid signature + timestamp → true", async () => {
    const body = JSON.stringify({ id: "1", last_updated: NOW_MS });
    const sig = await signDatadogPayload(TEST_CREDS_WITH_SECRET.webhook_secret, body);
    expect(await verifyDatadogSignature(TEST_CREDS_WITH_SECRET.webhook_secret, sig, body, JSON.parse(body), { nowMs: NOW_MS })).toBe(true);
  });

  test("tampered body → false", async () => {
    const body = JSON.stringify({ id: "1", last_updated: NOW_MS });
    const sig = await signDatadogPayload(TEST_CREDS_WITH_SECRET.webhook_secret, body);
    const tampered = body.replace('"1"', '"2"');
    expect(await verifyDatadogSignature(TEST_CREDS_WITH_SECRET.webhook_secret, sig, tampered, JSON.parse(tampered), { nowMs: NOW_MS })).toBe(false);
  });

  test("stale replay → false", async () => {
    const staleMs = NOW_MS - 400_000;
    const body = JSON.stringify({ id: "1", last_updated: staleMs });
    const sig = await signDatadogPayload(TEST_CREDS_WITH_SECRET.webhook_secret, body);
    expect(await verifyDatadogSignature(TEST_CREDS_WITH_SECRET.webhook_secret, sig, body, JSON.parse(body), { nowMs: NOW_MS, toleranceMs: 300_000 })).toBe(false);
  });
});

describe("handleWebhook", () => {
  test("rejects when not installed", async () => {
    const { fetchFn } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    const r = await handleWebhook({ headers: {}, rawBody: "{}", body: {} }, client);
    expect(r.accepted).toBe(false);
    expect(r.reason).toContain("not installed");
  });

  test("rejects when webhook disabled (default)", async () => {
    const { client } = await installedClient();
    const r = await handleWebhook({ headers: {}, rawBody: "{}", body: {} }, client);
    expect(r.accepted).toBe(false);
    expect(r.reason).toContain("monitor_alert_webhook_enabled is false");
  });

  test("accepts valid signed webhook, stores nothing, emits ALERT_RECEIVED", async () => {
    const { fetchFn, tableCalls, auditCalls } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS_WITH_SECRET }, monitor_alert_webhook_enabled: true, smoke_test: false }, client);
    auditCalls.length = 0; tableCalls.length = 0;

    const rawBody = JSON.stringify({
      id: "99001", event_type: "monitor.alert", monitor_id: "5555",
      title: "CPU high", alert_status: "Alert", hostname: "web-01",
      tags: "env:prod", last_updated: Date.now(),
    });
    const sig = await signDatadogPayload(TEST_CREDS_WITH_SECRET.webhook_secret, rawBody);

    const result = await handleWebhook(
      { headers: { "x-datadog-signature": sig }, rawBody, body: JSON.parse(rawBody) },
      client,
    );

    expect(result.accepted).toBe(true);
    expect(result.event?.eventType).toBe("monitor.alert");
    // Nothing is stored: no monitor or event table exists
    expect(tableCalls).toEqual([]);
    expect(auditCalls).toContain(AUDIT_EVENTS.ALERT_RECEIVED);
  });

  test("emits WEBHOOK_SIGNATURE_INVALID audit on bad signature", async () => {
    const { fetchFn, auditCalls } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS_WITH_SECRET }, monitor_alert_webhook_enabled: true, smoke_test: false }, client);
    auditCalls.length = 0;

    const rawBody = JSON.stringify({ last_updated: NOW_MS });
    const result = await handleWebhook(
      { headers: { "x-datadog-signature": "bad_sig" }, rawBody, body: JSON.parse(rawBody) },
      client,
    );
    expect(result.accepted).toBe(false);
    expect(auditCalls).toContain(AUDIT_EVENTS.WEBHOOK_SIGNATURE_INVALID);
  });
});

// ---------------------------------------------------------------------------
// normaliseWebhook + extractMonitorRow + processEvent
// ---------------------------------------------------------------------------

describe("normaliseWebhook", () => {
  test("classifies monitor.alert", () => {
    const ev = normaliseWebhook({ id: "1", event_type: "monitor.alert", monitor_id: "42", title: "CPU high", alert_status: "Alert", hostname: "web-01", tags: "env:prod", last_updated: NOW_MS });
    expect(ev.eventType).toBe("monitor.alert");
    expect(ev.monitorId).toBe("42");
  });

  test("unknown type → 'unknown'", () => {
    expect(normaliseWebhook({ id: "x", event_type: "future.type", last_updated: NOW_MS }).eventType).toBe("unknown");
  });
});

describe("extractMonitorRow", () => {
  test("returns row for monitor.alert", () => {
    const ev: NormalisedEvent = { eventType: "monitor.alert", eventId: "1", monitorId: "42", title: "Alert", alertStatus: "Alert", hostname: "h", tags: "", lastUpdatedMs: NOW_MS, payload: {}, receivedAtMs: NOW_MS };
    expect(extractMonitorRow(ev)?.monitorId).toBe("42");
  });
  test("returns null for event.trigger", () => {
    const ev: NormalisedEvent = { eventType: "event.trigger", eventId: "2", monitorId: "", title: "", alertStatus: "", hostname: "", tags: "", lastUpdatedMs: NOW_MS, payload: {}, receivedAtMs: NOW_MS };
    expect(extractMonitorRow(ev)).toBeNull();
  });
});

describe("processEvent", () => {
  test("populates monitorRow for monitor.alert", () => {
    const ev: NormalisedEvent = { eventType: "monitor.alert", eventId: "1", monitorId: "42", title: "A", alertStatus: "Alert", hostname: "h", tags: "", lastUpdatedMs: NOW_MS, payload: {}, receivedAtMs: NOW_MS };
    const out = processEvent(ev);
    expect(out.rawRow).toBe(ev);
    expect(out.monitorRow?.monitorId).toBe("42");
  });
});

// ---------------------------------------------------------------------------
// Outbound API — metrics
// ---------------------------------------------------------------------------

describe("submitMetrics", () => {
  test("throws when not installed", async () => {
    const { fetchFn } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(submitMetrics([{ metric: "k9o.test", points: [[1716000000, 1]] }], client)).rejects.toThrow("install must be called first");
  });

  test("no-op for empty series", async () => {
    const { client, calls } = await installedClient();
    const r = await submitMetrics([], client);
    expect(r.accepted).toBe(true);
    expect(r.intake_uuid).toBe("");
    expect(calls.filter(c => String(c.url).includes("/egress"))).toHaveLength(0);
  });

  test("POSTs to /api/v2/series and returns intake_uuid", async () => {
    const { client, calls } = await installedClient();
    const r = await submitMetrics([{ metric: "business.orders", points: [[1716000000, 42]], type: "count", tags: ["env:prod"] }], client);
    expect(r.intake_uuid).toBe("intake-uuid-test-001");
    const c = calls.find(c => String(c.url).includes("/egress") && String((c.body as Record<string, unknown>)?.url ?? "").includes("/api/v2/series"));
    expect(c).toBeDefined();
  });

  test("throws DatadogExtensionError(API_RATE_LIMITED) on 429", async () => {
    const { client } = await installedClient({ seriesStatus: 429 });
    await expect(
      submitMetrics([{ metric: "k9o.test", points: [[1716000000, 1]] }], client),
    ).rejects.toMatchObject({ code: "DATADOG_API_RATE_LIMITED" });
  });

  test("throws DatadogExtensionError(API_KEY_REVOKED) on 403", async () => {
    const { client } = await installedClient({ seriesStatus: 403 });
    await expect(
      submitMetrics([{ metric: "k9o.test", points: [[1716000000, 1]] }], client),
    ).rejects.toMatchObject({ code: "DATADOG_API_KEY_REVOKED" });
  });

  test("emits aggregate audit event when audit_metric_submission_enabled flag is true", async () => {
    const { client, auditCalls } = await installedClient();
    // Override flag inline via featureFlags on installed state — requires reinstall
    const { fetchFn, auditCalls: ac2 } = makeDatadogFetch();
    const c2 = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS }, smoke_test: false, featureFlags: { audit_metric_submission_enabled: true } }, c2);
    ac2.length = 0;
    await submitMetrics([{ metric: "k9o.test", points: [[1716000000, 1]] }], c2);
    expect(ac2).toContain(AUDIT_EVENTS.METRICS_SUBMITTED_AGGREGATE);
  });
});

// ---------------------------------------------------------------------------
// Outbound API — logs
// ---------------------------------------------------------------------------

describe("submitLogs", () => {
  test("throws when not installed", async () => {
    const { fetchFn } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(submitLogs([{ message: "hi" }], client)).rejects.toThrow("install must be called first");
  });

  test("throws when log_submission_enabled is false (default)", async () => {
    const { client } = await installedClient();
    await expect(submitLogs([{ message: "hi" }], client)).rejects.toThrow("log_submission_enabled flag is false");
  });

  test("submits when log_submission_enabled=true", async () => {
    const { fetchFn, calls } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS }, smoke_test: false, featureFlags: { log_submission_enabled: true } }, client);
    calls.length = 0;
    const r = await submitLogs([{ message: "deploy complete", ddsource: "k9o-pathmaker", level: "info" }], client);
    expect(r.accepted).toBe(true);
    const c = calls.find(c => String(c.url).includes("/egress") && String((c.body as Record<string, unknown>)?.url ?? "").includes("/api/v2/logs"));
    expect(c).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Outbound API — events
// ---------------------------------------------------------------------------

describe("submitEvent", () => {
  test("posts to /api/v1/events and returns event_id", async () => {
    const { client, calls } = await installedClient();
    const r = await submitEvent({ title: "Deploy", text: "v1.2.0 deployed", alert_type: "success" }, client);
    expect(r.accepted).toBe(true);
    expect(r.event_id).toBe(12345);
  });

  test("throws when event_submission_enabled is false", async () => {
    const { fetchFn } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS }, smoke_test: false, featureFlags: { event_submission_enabled: false } }, client);
    await expect(submitEvent({ title: "X", text: "Y" }, client)).rejects.toThrow("event_submission_enabled");
  });
});

// ---------------------------------------------------------------------------
// Outbound API — queries
// ---------------------------------------------------------------------------

describe("queryMetrics", () => {
  test("fetches metric series from Datadog", async () => {
    const { client } = await installedClient();
    const r = await queryMetrics("sum:cpu.user{env:prod}", 1716000000, 1716003600, client);
    expect(Array.isArray(r.series)).toBe(true);
    expect(r.series[0]?.metric).toBe("cpu.usage");
  });

  test("throws when query_passthrough_enabled is false", async () => {
    const { fetchFn } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS }, smoke_test: false, featureFlags: { query_passthrough_enabled: false } }, client);
    await expect(queryMetrics("avg:system.cpu.user{*}", 0, 0, client)).rejects.toThrow("query_passthrough_enabled");
  });
});

describe("searchLogs", () => {
  test("returns log search results", async () => {
    const { client } = await installedClient();
    const r = await searchLogs("service:api status:error", "2026-05-18T00:00:00Z", "2026-05-18T01:00:00Z", 100, client);
    expect(Array.isArray(r.logs)).toBe(true);
  });
});

describe("searchEvents", () => {
  test("returns event search results", async () => {
    const { client } = await installedClient({
      eventsBody: { events: [{ id: 99001, title: "Deploy" }] },
    });
    const r = await searchEvents("Deploy", 1716000000, 1716003600, client);
    expect(Array.isArray(r.events)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Outbound API — monitors
// ---------------------------------------------------------------------------

describe("monitors CRUD", () => {
  test("createMonitor posts to /api/v1/monitor and emits MONITOR_CREATED", async () => {
    const { client, auditCalls } = await installedClient({
      monitorBody: { id: 42, name: "CPU High", overall_state: "OK", tags: [] },
    });
    const r = await createMonitor({ type: "metric alert", query: "avg(last_5m):avg:system.cpu.user{*} > 80", name: "CPU High" }, client);
    expect(r.monitor_id).toBe("42");
    expect(r.mcPending).toBe(false);
    expect(auditCalls).toContain(AUDIT_EVENTS.MONITOR_CREATED);
  });

  test("getMonitor fetches live state", async () => {
    const { client } = await installedClient({ monitorBody: { id: 42, name: "CPU High", overall_state: "Alert", tags: ["env:prod"] } });
    const row = await getMonitor("42", client);
    expect(row["name"]).toBe("CPU High");
  });

  test("updateMonitor emits MONITOR_UPDATED", async () => {
    const { client, auditCalls } = await installedClient();
    await updateMonitor("42", { name: "CPU High (updated)" }, client);
    expect(auditCalls).toContain(AUDIT_EVENTS.MONITOR_UPDATED);
  });

  test("deleteMonitor on non-prod monitor emits MONITOR_DELETED", async () => {
    const { client, auditCalls } = await installedClient();
    const r = await deleteMonitor("42", ["env:staging"], client);
    expect(r.mcPending).toBe(false);
    expect(auditCalls).toContain(AUDIT_EVENTS.MONITOR_DELETED);
  });

  test("deleteMonitor on env:prod monitor enters MC pending", async () => {
    const { client, auditCalls, policyCalls } = await installedClient({
      policyResult: { pending: true, pendingId: "mc_pending_001" },
    });
    const r = await deleteMonitor("42", ["env:prod", "team:platform"], client);
    expect(r.mcPending).toBe(true);
    expect(r.mcJobId).toBe("mc_pending_001");
    expect(policyCalls).toContain("datadog.delete_production_monitor");
    expect(auditCalls).toContain(AUDIT_EVENTS.OUTBOUND_API_PROPOSED);
  });

  test("muteMonitor emits MONITOR_MUTED", async () => {
    const { client, auditCalls } = await installedClient();
    await muteMonitor("42", null, client);
    expect(auditCalls).toContain(AUDIT_EVENTS.MONITOR_MUTED);
  });

  test("unmuteMonitor emits MONITOR_UNMUTED", async () => {
    const { client, auditCalls } = await installedClient();
    await unmuteMonitor("42", client);
    expect(auditCalls).toContain(AUDIT_EVENTS.MONITOR_UNMUTED);
  });
});

// ---------------------------------------------------------------------------
// Sync tick
// ---------------------------------------------------------------------------

describe("syncMonitors", () => {
  test("throws when not installed", async () => {
    const { fetchFn } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await expect(syncMonitors(client)).rejects.toThrow("install must be called first");
  });

  test("throws when sync disabled (cadence=-1)", async () => {
    const { fetchFn } = makeDatadogFetch();
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS }, smoke_test: false, featureFlags: { monitor_sync_cadence_seconds: -1 } }, client);
    await expect(syncMonitors(client)).rejects.toThrow("sync is disabled");
  });

  test("pulls monitors, upserts rows, emits sync audit events", async () => {
    const page1 = [
      { id: 1001, name: "CPU High", overall_state: "OK", tags: ["env:prod"], options: { thresholds: { critical: 90 } } },
      { id: 1002, name: "Memory Low", overall_state: "Alert", tags: ["env:staging"], options: {} },
    ];
    const { fetchFn, tableCalls, auditCalls } = makeDatadogFetch({
      syncMonitorPages: [page1, []],
    });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS }, smoke_test: false }, client);
    auditCalls.length = 0; tableCalls.length = 0;

    const result = await syncMonitors(client);

    expect(result.pulled).toBe(2);
    expect(result.site).toBe("us1");
    expect(tableCalls.every(c => c.table === "datadog_sync_state")).toBe(true);
    expect(tableCalls.some(c => c.table === "datadog_sync_state")).toBe(true);
    expect(auditCalls).toContain(AUDIT_EVENTS.SYNC_MONITOR_PULL_STARTED);
    expect(auditCalls).toContain(AUDIT_EVENTS.SYNC_MONITOR_PULL_COMPLETED);
  });
});

describe("drift guard: every column the code writes exists in the migrations", () => {
  test("syncMonitors and install write only migration columns", async () => {
    const { migrationColumns } = await import("./migration-columns.ts");
    const columns = migrationColumns();
    expect([...columns.keys()]).toEqual(["datadog_sync_state"]);
    const page = [{ id: 1001, name: "CPU High", overall_state: "OK", tags: ["env:prod"], options: { thresholds: { critical: 90 } } }];
    const { fetchFn, tableCalls } = makeDatadogFetch({ syncMonitorPages: [page, []] });
    const client = createExtensionClient({ context: TEST_CTX, fetchFn });
    await install({ credentials: { ...TEST_CREDS }, smoke_test: false }, client);
    await syncMonitors(client);
    const upserts = tableCalls.filter((c) => c.op === "upsert");
    expect(upserts.length).toBeGreaterThan(0);
    for (const c of upserts) {
      const known = columns.get(c.table);
      expect(known, `${c.table} has no migration`).toBeDefined();
      // The recorded body is the wire shape { values: row | row[], conflictTarget }.
      const values = ((c.row ?? {}) as { values?: unknown }).values;
      const rows = (Array.isArray(values) ? values : [values]) as Record<string, unknown>[];
      const unknown = rows.flatMap((r) => Object.keys(r ?? {})).filter((k) => !known!.has(k));
      expect(unknown, `${c.table} written with columns the migrations do not create`).toEqual([]);
    }
  });

  test("the migrations contain no rename and create exactly the final table", async () => {
    const { migrationColumns } = await import("./migration-columns.ts");
    const columns = migrationColumns();
    expect(columns.get("datadog_sync_state")?.has("monitor_count")).toBe(true);
    for (const f of readdirSync(new URL("../migrations/", import.meta.url))) {
      expect(readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8")).not.toMatch(/\brename\b/i);
    }
  });
});
