/**
 * k9o-datadog — outbound API surface.
 *
 * Typed outbound module following the Stack-SDK call shape contract.
 * Covers the full customer-observable capability surface:
 *
 *   - Metrics: submit (POST /api/v2/series) + query (GET /api/v1/query)
 *   - Logs: submit (POST /api/v2/logs) + search (POST /api/v2/logs/events/search)
 *   - Events: submit (POST /api/v1/events) + search (GET /api/v1/events)
 *   - Monitors: create / get / update / delete / mute / unmute
 *
 * All methods:
 *   - Take `creds: Credentials` (pre-decrypted by caller) + `k9o: ExtensionClient`
 *   - Throw `DatadogExtensionError` for known failure modes (per the error contract)
 *   - Respect feature flag gates via `flags: FeatureFlags` parameter
 *   - Surface MC evaluation result from `k9o.policy` for gated monitor mutations
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { authHeaders, apiBaseUrl, type Credentials } from "./auth.ts";
import {
  DATADOG_ERROR_CODES,
  DatadogExtensionError,
} from "./errors.ts";
import type { FeatureFlags } from "./config.ts";

// ---------------------------------------------------------------------------
// Shared HTTP helpers
// ---------------------------------------------------------------------------

/** Parse Retry-After from a 429 response; defaults to 60 seconds. */
function retryAfterSeconds(resp: Response): number {
  // Response.headers may not be present in all test stubs
  const h = (resp as Response & { headers?: { get?(k: string): string | null } }).headers;
  const raw = h?.get?.("Retry-After") ?? null;
  const n = raw !== null ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 60;
}

/** Raise typed DatadogExtensionError for Datadog-side HTTP error codes. */
async function checkDatadogResponse(resp: Response, context: string): Promise<void> {
  if (resp.status === 429) {
    throw new DatadogExtensionError(
      DATADOG_ERROR_CODES.API_RATE_LIMITED,
      `Datadog rate limit hit: ${context}`,
      { retryAfterSeconds: retryAfterSeconds(resp) },
    );
  }
  if (resp.status === 403) {
    throw new DatadogExtensionError(
      DATADOG_ERROR_CODES.API_KEY_REVOKED,
      `Datadog API key revoked or Application key lacks permission (HTTP 403): ${context}`,
    );
  }
  if (resp.status === 404) {
    throw new DatadogExtensionError(
      DATADOG_ERROR_CODES.MONITOR_NOT_FOUND,
      `Datadog resource not found (HTTP 404): ${context}`,
    );
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => "(unreadable)");
    throw new Error(`Datadog API error (${resp.status}): ${context} — ${body}`);
  }
}

// ---------------------------------------------------------------------------
// Types — mirror the Stack-SDK call shapes
// ---------------------------------------------------------------------------

export type MetricPoint = [number, number]; // [unix_ts_seconds, value]

export type MetricSeriesInput = {
  metric: string;
  points: MetricPoint[];
  type?: "gauge" | "count" | "rate";
  tags?: string[];
  host?: string;
};

export type MetricSeriesResult = {
  metric: string;
  display_name?: string;
  pointlist: [number, number][];
  start: number;
  end: number;
  length: number;
  scope: string;
};

export type LogEntry = {
  message: string;
  ddsource?: string;
  ddtags?: string;
  hostname?: string;
  service?: string;
  level?: "debug" | "info" | "warn" | "error" | "critical";
};

export type MonitorCreateRequest = {
  type: "metric alert" | "service check" | "event alert" | "query alert" | "composite";
  query: string;
  name: string;
  message?: string;
  tags?: string[];
  options?: Record<string, unknown>;
};

export type MonitorUpdateRequest = {
  name?: string;
  message?: string;
  query?: string;
  tags?: string[];
  options?: Record<string, unknown>;
};

export type MonitorMutationResult = {
  monitor_id: string;
  mcPending: boolean;
  mcRejected: boolean;
  mcJobId: string | null;
};

// Policy IDs — matched by the platform MC engine per project policy configuration
const POLICY_DELETE_PRODUCTION_MONITOR = "datadog.delete_production_monitor";
const POLICY_BULK_MUTE_MONITORS = "datadog.bulk_mute_monitors";

/** True when the monitor's tags include any `env:prod*` variant. */
function isProductionMonitor(tags: string[]): boolean {
  return tags.some(t => t.startsWith("env:prod"));
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

function datadogMetricType(type: "gauge" | "count" | "rate"): number {
  if (type === "count") return 1;
  if (type === "rate") return 2;
  return 3; // gauge (default)
}

/**
 * submitMetrics — push metric series to Datadog REST API v2 /api/v2/series.
 * Gated by `flags.metric_submission_enabled`.
 */
export async function submitMetrics(
  series: MetricSeriesInput[],
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<{ accepted: boolean; intake_uuid: string }> {
  if (!flags.metric_submission_enabled) {
    throw new Error("metric_submission_enabled flag is false");
  }
  if (series.length === 0) return { accepted: true, intake_uuid: "" };

  const url = `${apiBaseUrl(creds.site)}/api/v2/series`;
  const resp = await k9o.fetch(url, {
    method: "POST",
    headers: authHeaders(creds.api_key, creds.app_key),
    body: JSON.stringify({
      series: series.map(s => ({
        metric: s.metric,
        type: datadogMetricType(s.type ?? "gauge"),
        points: s.points.map(([ts, val]) => ({ timestamp: ts, value: val })),
        ...(s.tags ? { tags: s.tags } : {}),
        ...(s.host ? { resources: [{ name: s.host, type: "host" }] } : {}),
      })),
    }),
  });

  await checkDatadogResponse(resp, `metrics.submit (${series.length} series)`);
  const raw = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  const errors = raw["errors"];
  if (Array.isArray(errors) && errors.length > 0) {
    throw new Error(`Datadog metrics errors: ${JSON.stringify(errors)}`);
  }
  return { accepted: true, intake_uuid: String(raw["intake_uuid"] ?? raw["requestId"] ?? "") };
}

/**
 * queryMetrics — execute a Datadog metrics query (GET /api/v1/query).
 * Gated by `flags.query_passthrough_enabled`.
 */
export async function queryMetrics(
  query: string,
  from: number,
  to: number,
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<{ series: MetricSeriesResult[] }> {
  if (!flags.query_passthrough_enabled) {
    throw new Error("query_passthrough_enabled flag is false");
  }
  const params = new URLSearchParams({ query, from: String(Math.floor(from)), to: String(Math.floor(to)) });
  const url = `${apiBaseUrl(creds.site)}/api/v1/query?${params}`;

  const resp = await k9o.fetch(url, {
    method: "GET",
    headers: authHeaders(creds.api_key, creds.app_key),
  });

  if (resp.status === 400) {
    const body = await resp.text().catch(() => "");
    if (body.toLowerCase().includes("time range") || body.toLowerCase().includes("lookback")) {
      throw new DatadogExtensionError(DATADOG_ERROR_CODES.QUERY_TIME_RANGE_EXCEEDED, body);
    }
    throw new DatadogExtensionError(DATADOG_ERROR_CODES.QUERY_INVALID, body);
  }
  await checkDatadogResponse(resp, `metrics.query "${query}"`);

  const raw = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  const series = (raw["series"] as MetricSeriesResult[] | undefined) ?? [];
  return { series };
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

/**
 * submitLogs — push structured logs to Datadog Log Management (POST /api/v2/logs).
 * Gated by `flags.log_submission_enabled`.
 */
export async function submitLogs(
  logs: LogEntry[],
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<{ accepted: boolean }> {
  if (!flags.log_submission_enabled) {
    throw new Error("log_submission_enabled flag is false");
  }
  if (logs.length === 0) return { accepted: true };

  const url = `${apiBaseUrl(creds.site)}/api/v2/logs`;
  const resp = await k9o.fetch(url, {
    method: "POST",
    headers: authHeaders(creds.api_key, creds.app_key),
    body: JSON.stringify(logs.map(l => ({
      message: l.message,
      ...(l.ddsource ? { ddsource: l.ddsource } : {}),
      ...(l.ddtags ? { ddtags: l.ddtags } : {}),
      ...(l.hostname ? { hostname: l.hostname } : {}),
      ...(l.service ? { service: l.service } : {}),
      ...(l.level ? { status: l.level } : {}),
    }))),
  });

  await checkDatadogResponse(resp, `logs.submit (${logs.length} entries)`);
  return { accepted: true };
}

/**
 * searchLogs — search Datadog Log Management (POST /api/v2/logs/events/search).
 * Gated by `flags.query_passthrough_enabled`.
 */
export async function searchLogs(
  query: string,
  from: string,
  to: string,
  limit: number = 300,
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<{ logs: Record<string, unknown>[]; status: string }> {
  if (!flags.query_passthrough_enabled) {
    throw new Error("query_passthrough_enabled flag is false");
  }
  const url = `${apiBaseUrl(creds.site)}/api/v2/logs/events/search`;
  const resp = await k9o.fetch(url, {
    method: "POST",
    headers: authHeaders(creds.api_key, creds.app_key),
    body: JSON.stringify({
      filter: { query, from, to },
      page: { limit: Math.min(limit, 1000) },
    }),
  });

  if (resp.status === 400) {
    const body = await resp.text().catch(() => "");
    throw new DatadogExtensionError(DATADOG_ERROR_CODES.QUERY_INVALID, body);
  }
  await checkDatadogResponse(resp, `logs.search "${query}"`);
  const raw = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  return {
    logs: (raw["data"] as Record<string, unknown>[] | undefined) ?? [],
    status: String((raw["meta"] as Record<string, unknown> | undefined)?.["status"] ?? "done"),
  };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/**
 * submitEvent — post a Datadog event (POST /api/v1/events).
 * Gated by `flags.event_submission_enabled`.
 */
export async function submitEvent(
  event: {
    title: string;
    text: string;
    priority?: "normal" | "low";
    alert_type?: "error" | "warning" | "info" | "success";
    tags?: string[];
    date_happened?: number;
  },
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<{ accepted: boolean; event_id: number | null }> {
  if (!flags.event_submission_enabled) {
    throw new Error("event_submission_enabled flag is false");
  }
  const url = `${apiBaseUrl(creds.site)}/api/v1/events`;
  const resp = await k9o.fetch(url, {
    method: "POST",
    headers: authHeaders(creds.api_key, creds.app_key),
    body: JSON.stringify({
      title: event.title,
      text: event.text,
      priority: event.priority ?? "normal",
      alert_type: event.alert_type ?? "info",
      ...(event.tags ? { tags: event.tags } : {}),
      ...(event.date_happened ? { date_happened: event.date_happened } : {}),
    }),
  });

  await checkDatadogResponse(resp, `events.submit "${event.title}"`);
  const raw = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  const ev = raw["event"] as Record<string, unknown> | undefined;
  return {
    accepted: true,
    event_id: ev ? Number(ev["id"]) : null,
  };
}

/**
 * searchEvents — query Datadog Events API (GET /api/v1/events).
 * Gated by `flags.query_passthrough_enabled`.
 */
export async function searchEvents(
  query: string,
  start: number,
  end: number,
  priority: "normal" | "low" = "normal",
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<{ events: Record<string, unknown>[] }> {
  if (!flags.query_passthrough_enabled) {
    throw new Error("query_passthrough_enabled flag is false");
  }
  const params = new URLSearchParams({
    start: String(Math.floor(start)),
    end: String(Math.floor(end)),
    q: query,
    priority,
  });
  const url = `${apiBaseUrl(creds.site)}/api/v1/events?${params}`;
  const resp = await k9o.fetch(url, {
    method: "GET",
    headers: authHeaders(creds.api_key, creds.app_key),
  });

  await checkDatadogResponse(resp, `events.search "${query}"`);
  const raw = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  return { events: (raw["events"] as Record<string, unknown>[] | undefined) ?? [] };
}

// ---------------------------------------------------------------------------
// Monitors
// ---------------------------------------------------------------------------

/**
 * createMonitor — create a Datadog monitor (POST /api/v1/monitor).
 * Gated by `flags.monitor_management_enabled`.
 */
export async function createMonitor(
  req: MonitorCreateRequest,
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<MonitorMutationResult> {
  if (!flags.monitor_management_enabled) {
    throw new Error("monitor_management_enabled flag is false");
  }
  const url = `${apiBaseUrl(creds.site)}/api/v1/monitor`;
  const resp = await k9o.fetch(url, {
    method: "POST",
    headers: authHeaders(creds.api_key, creds.app_key),
    body: JSON.stringify({
      type: req.type,
      query: req.query,
      name: req.name,
      ...(req.message ? { message: req.message } : {}),
      ...(req.tags ? { tags: req.tags } : {}),
      ...(req.options ? { options: req.options } : {}),
    }),
  });

  await checkDatadogResponse(resp, `monitors.create "${req.name}"`);
  const raw = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  return { monitor_id: String(raw["id"] ?? ""), mcPending: false, mcRejected: false, mcJobId: null };
}

/**
 * getMonitor — fetch live monitor state (GET /api/v1/monitor/{id}).
 * Gated by `flags.monitor_management_enabled`.
 */
export async function getMonitor(
  monitorId: string,
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<Record<string, unknown>> {
  if (!flags.monitor_management_enabled) {
    throw new Error("monitor_management_enabled flag is false");
  }
  const url = `${apiBaseUrl(creds.site)}/api/v1/monitor/${encodeURIComponent(monitorId)}`;
  const resp = await k9o.fetch(url, {
    method: "GET",
    headers: authHeaders(creds.api_key, creds.app_key),
  });

  await checkDatadogResponse(resp, `monitors.get ${monitorId}`);
  return (await resp.json().catch(() => ({}))) as Record<string, unknown>;
}

/**
 * updateMonitor — update a monitor (PUT /api/v1/monitor/{id}).
 * Gated by `flags.monitor_management_enabled`.
 */
export async function updateMonitor(
  monitorId: string,
  req: MonitorUpdateRequest,
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<MonitorMutationResult> {
  if (!flags.monitor_management_enabled) {
    throw new Error("monitor_management_enabled flag is false");
  }
  const url = `${apiBaseUrl(creds.site)}/api/v1/monitor/${encodeURIComponent(monitorId)}`;
  const resp = await k9o.fetch(url, {
    method: "PUT",
    headers: authHeaders(creds.api_key, creds.app_key),
    body: JSON.stringify(req),
  });

  await checkDatadogResponse(resp, `monitors.update ${monitorId}`);
  return { monitor_id: monitorId, mcPending: false, mcRejected: false, mcJobId: null };
}

/**
 * deleteMonitor — delete a monitor (DELETE /api/v1/monitor/{id}).
 *
 * MC-gated when:
 *   (a) monitor has `env:prod*` tag AND `flags.mc_production_monitor_delete_always_gated`
 *   (b) (future: rate-based gating per `mc_outbound_threshold_monitor_deletes_per_hour`)
 *
 * Gated by `flags.monitor_management_enabled`.
 */
export async function deleteMonitor(
  monitorId: string,
  monitorTags: string[],
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<MonitorMutationResult> {
  if (!flags.monitor_management_enabled) {
    throw new Error("monitor_management_enabled flag is false");
  }

  const requiresMc =
    flags.mc_production_monitor_delete_always_gated && isProductionMonitor(monitorTags);

  if (requiresMc) {
    const decision = await k9o.policy.evaluate(POLICY_DELETE_PRODUCTION_MONITOR, {
      monitorId,
      tags: monitorTags,
    });
    if (decision.pending) {
      return { monitor_id: monitorId, mcPending: true, mcRejected: false, mcJobId: decision.pendingId ?? null };
    }
    if (!decision.allowed) {
      // MC explicitly rejected the delete — caller emits OUTBOUND_API_REJECTED audit event.
      return { monitor_id: monitorId, mcPending: false, mcRejected: true, mcJobId: null };
    }
  }

  const url = `${apiBaseUrl(creds.site)}/api/v1/monitor/${encodeURIComponent(monitorId)}`;
  const resp = await k9o.fetch(url, {
    method: "DELETE",
    headers: authHeaders(creds.api_key, creds.app_key),
  });

  await checkDatadogResponse(resp, `monitors.delete ${monitorId}`);
  return { monitor_id: monitorId, mcPending: false, mcRejected: false, mcJobId: null };
}

/**
 * muteMonitor — mute a monitor (POST /api/v1/monitor/{id}/mute).
 * Gated by `flags.monitor_management_enabled`.
 */
export async function muteMonitor(
  monitorId: string,
  endEpochSeconds: number | null,
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<MonitorMutationResult> {
  if (!flags.monitor_management_enabled) {
    throw new Error("monitor_management_enabled flag is false");
  }
  const url = `${apiBaseUrl(creds.site)}/api/v1/monitor/${encodeURIComponent(monitorId)}/mute`;
  const body = endEpochSeconds !== null ? JSON.stringify({ end: endEpochSeconds }) : "{}";
  const resp = await k9o.fetch(url, {
    method: "POST",
    headers: authHeaders(creds.api_key, creds.app_key),
    body,
  });

  await checkDatadogResponse(resp, `monitors.mute ${monitorId}`);
  return { monitor_id: monitorId, mcPending: false, mcRejected: false, mcJobId: null };
}

/**
 * unmuteMonitor — unmute a monitor (POST /api/v1/monitor/{id}/unmute).
 * Gated by `flags.monitor_management_enabled`.
 */
export async function unmuteMonitor(
  monitorId: string,
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<MonitorMutationResult> {
  if (!flags.monitor_management_enabled) {
    throw new Error("monitor_management_enabled flag is false");
  }
  const url = `${apiBaseUrl(creds.site)}/api/v1/monitor/${encodeURIComponent(monitorId)}/unmute`;
  const resp = await k9o.fetch(url, {
    method: "POST",
    headers: authHeaders(creds.api_key, creds.app_key),
    body: "{}",
  });

  await checkDatadogResponse(resp, `monitors.unmute ${monitorId}`);
  return { monitor_id: monitorId, mcPending: false, mcRejected: false, mcJobId: null };
}
