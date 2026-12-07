/**
 * k9o-datadog — monitor sync tick.
 *
 * Background WASM tick that pulls current monitor state from Datadog
 * `/api/v1/monitor` and records the count in `datadog_sync_state` (no monitor table).
 *
 * On each tick:
 *   1. Emit `sync.monitor_pull_started` audit event.
 *   2. GET /api/v1/monitor (paginated) → all monitors for this site.
 *   3. Advance `datadog_sync_state` with last_monitor_sync_at + monitor_count.
 *   4. Emit `sync.monitor_pull_completed` audit event.
 *
 * On any fetch error:
 *   - Emit `sync.monitor_pull_failed` audit event with last_error.
 *   - Rethrow for caller to handle backoff.
 *
 * Gated by `flags.monitor_sync_cadence_seconds !== -1`.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { authHeaders, apiBaseUrl, type Credentials } from "./auth.ts";
import {
  DATADOG_ERROR_CODES,
  DatadogExtensionError,
} from "./errors.ts";
import { AUDIT_EVENTS } from "./audit-events.ts";
import type { FeatureFlags } from "./config.ts";

export type MonitorSyncResult = {
  pulled: number;
  stateChanges: number;
  site: string;
  syncedAt: number;
};

type DatadogMonitorApiRow = {
  id: number;
  name: string;
  overall_state: string;
  tags: string[];
  options?: Record<string, unknown>;
  query?: string;
};

/**
 * syncMonitors — execute one monitor-sync tick.
 *
 * Pulls all monitors from Datadog and advances `datadog_sync_state`.
 */
export async function syncMonitors(
  creds: Credentials,
  k9o: ExtensionClient,
  flags: FeatureFlags,
): Promise<MonitorSyncResult> {
  if (flags.monitor_sync_cadence_seconds === -1) {
    throw new Error("monitor sync is disabled (monitor_sync_cadence_seconds=-1)");
  }

  const startedAt = Date.now();
  await k9o.audit.emit(AUDIT_EVENTS.SYNC_MONITOR_PULL_STARTED, {
    site: creds.site,
    started_at: startedAt,
  });

  let monitors: DatadogMonitorApiRow[];
  try {
    monitors = await fetchAllMonitors(creds, k9o);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await k9o.audit.emit(AUDIT_EVENTS.SYNC_MONITOR_PULL_FAILED, {
      site: creds.site,
      error: errMsg,
    });
    // Advance sync_state with last_error
    await k9o.tables.upsert(
      "datadog_sync_state",
      {
        site: creds.site,
        last_error: errMsg,
      },
      { conflictTarget: ["site"] },
    );
    throw err;
  }

  // Monitors are counted, not stored: this extension keeps no monitor table, so no previous state exists to diff against.
  const stateChanges = 0;

  // Advance sync state
  await k9o.tables.upsert(
    "datadog_sync_state",
    {
      site: creds.site,
      last_monitor_sync_at: new Date(startedAt).toISOString(),
      lag_monitors: 0,
      last_error: null,
      monitor_count: monitors.length,
    },
    { conflictTarget: ["site"] },
  );

  await k9o.audit.emit(AUDIT_EVENTS.SYNC_MONITOR_PULL_COMPLETED, {
    site: creds.site,
    pulled: monitors.length,
    state_changes: stateChanges,
    duration_ms: Date.now() - startedAt,
  });

  return {
    pulled: monitors.length,
    stateChanges,
    site: creds.site,
    syncedAt: startedAt,
  };
}

/** Paginate GET /api/v1/monitor until all monitors are retrieved. */
async function fetchAllMonitors(
  creds: Credentials,
  k9o: ExtensionClient,
): Promise<DatadogMonitorApiRow[]> {
  const all: DatadogMonitorApiRow[] = [];
  const pageSize = 100;
  let page = 0;

  while (true) {
    const params = new URLSearchParams({
      page: String(page),
      page_size: String(pageSize),
      with_downtimes: "false",
    });
    const url = `${apiBaseUrl(creds.site)}/api/v1/monitor?${params}`;
    const resp = await k9o.fetch(url, {
      method: "GET",
      headers: authHeaders(creds.api_key, creds.app_key),
    });

    if (resp.status === 429) {
      const h = (resp as Response & { headers?: { get?(k: string): string | null } }).headers;
      const ra = h?.get?.("Retry-After");
      throw new DatadogExtensionError(
        DATADOG_ERROR_CODES.API_RATE_LIMITED,
        `Datadog rate limit hit during monitor sync`,
        { retryAfterSeconds: ra ? Number(ra) : 60 },
      );
    }
    if (resp.status === 403) {
      throw new DatadogExtensionError(
        DATADOG_ERROR_CODES.API_KEY_REVOKED,
        `Datadog API key revoked during monitor sync (HTTP 403)`,
      );
    }
    if (!resp.ok) {
      const body = await resp.text().catch(() => "(unreadable)");
      throw new Error(`Datadog monitor list failed (${resp.status}): ${body}`);
    }

    const raw = (await resp.json().catch(() => [])) as DatadogMonitorApiRow[];
    if (!Array.isArray(raw) || raw.length === 0) break;

    all.push(...raw);
    if (raw.length < pageSize) break; // last page
    page++;
  }

  return all;
}
