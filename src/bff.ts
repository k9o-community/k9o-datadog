/**
 * k9o-datadog: BFF handler for the Console iframe, `GET /sync/status`.
 *
 * It calls Datadog nowhere. It reads this extension's own `datadog_sync_state` row through the project tables client
 * and builds the response field by field from an allowlist, so nothing else on the row (or any other column the
 * table gains later) leaves here. Query strings and bodies are never logged.
 *
 * Left unbuilt (they call Datadog, or rotate keys, and wait on the platform's send route):
 * `POST /sync/trigger`, `POST /install`, `POST /uninstall`, `POST /keys/rotate`, metric/log/event submit and search,
 * and monitor create/update/mute/unmute/delete.
 */
import type { BffHandler, BffNamespace } from "@k9o/extension-runtime";
import { createExtensionClient } from "@k9o/extension-runtime";

export const SYNC_STATUS_PATH = "/sync/status";

/** The slice of `k9o.tables` this handler reads (structural; the real client also returns a page cursor). */
export type BffTables = {
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: {
      select?: string[];
      order?: Array<{ field: string; dir: "asc" | "desc" }>;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{ rows: Array<Record<string, unknown>>; cursor?: string | null }>;
};

/** The only columns of `datadog_sync_state` this handler asks for. */
export const SYNC_STATE_COLUMNS = [
  "site",
  "installed_at",
  "last_event_at",
  "last_health_check",
  "last_monitor_sync_at",
  "lag_monitors",
  "monitor_count",
  "last_error",
] as const;

export type SyncStatusView = {
  /** The Datadog site (us1, us3, us5, eu1, ap1); it identifies the connection. */
  site: string;
  installed_at?: number;
  last_event_at?: number;
  last_health_check_at?: number;
  last_monitor_sync_at?: number;
  monitor_count: number;
  lag_monitors: number;
  /** True when the last monitor sync failed. The error text is never returned: it is written from vendor responses. */
  last_sync_failed: boolean;
};

function reply(status: number, code: string, message: string) {
  return { status, body: { code, message } };
}

function firstQuery(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim() : "";
}

/** Epoch seconds from a timestamp column (ISO string, Date or number of ms), or undefined. */
function toSeconds(v: unknown): number | undefined {
  let ms: number | undefined;
  if (typeof v === "number" && Number.isFinite(v)) ms = v;
  else if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) ms = t;
  } else if (v instanceof Date && Number.isFinite(v.getTime())) ms = v.getTime();
  return ms === undefined ? undefined : Math.floor(ms / 1000);
}

function toCount(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function hasText(v: unknown): boolean {
  return typeof v === "string" && v.trim() !== "";
}

/** Builds the view the Console page reads, from the one row for `site`; null when the site is not connected. */
export async function buildSyncStatus(tables: BffTables, site: string): Promise<SyncStatusView | null> {
  const { rows } = await tables.query("datadog_sync_state", { site }, { select: [...SYNC_STATE_COLUMNS], limit: 2 });
  // A gateway that ignores the filter must not show another site's row.
  const row = rows.find((r) => r["site"] === site);
  if (!row) return null;

  const installedAt = toSeconds(row["installed_at"]);
  const lastEventAt = toSeconds(row["last_event_at"]);
  const lastHealthCheckAt = toSeconds(row["last_health_check"]);
  const lastMonitorSyncAt = toSeconds(row["last_monitor_sync_at"]);
  return {
    site,
    ...(installedAt !== undefined ? { installed_at: installedAt } : {}),
    ...(lastEventAt !== undefined ? { last_event_at: lastEventAt } : {}),
    ...(lastHealthCheckAt !== undefined ? { last_health_check_at: lastHealthCheckAt } : {}),
    ...(lastMonitorSyncAt !== undefined ? { last_monitor_sync_at: lastMonitorSyncAt } : {}),
    monitor_count: toCount(row["monitor_count"]),
    lag_monitors: toCount(row["lag_monitors"]),
    last_sync_failed: hasText(row["last_error"]),
  };
}

export type BffDeps = {
  /** Builds the tables client for one dispatch from its `ctx.client`. */
  tablesFor: (ctx: Parameters<BffHandler>[1]) => BffTables;
};

export function makeBffHandlers(deps: BffDeps): { status: BffHandler } {
  const status: BffHandler = async (req, ctx) => {
    const site = firstQuery(req.query["account_id"]);
    if (site === "") return reply(400, "invalid_request", "account_id is required.");
    const view = await buildSyncStatus(deps.tablesFor(ctx), site);
    if (view === null) return reply(404, "not_found", "No Datadog site with that id is connected.");
    return { status: 200, body: view };
  };
  return { status };
}

/** Registers the Console BFF handlers. The paths are exactly the manifest's declared external endpoints. */
export function registerBff(bff: BffNamespace, extensionSlug: string): void {
  const { status } = makeBffHandlers({
    tablesFor: (ctx) =>
      createExtensionClient({
        context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? extensionSlug },
      }).tables as unknown as BffTables,
  });
  bff.handle(SYNC_STATUS_PATH, status);
}
