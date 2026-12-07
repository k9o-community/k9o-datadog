/**
 * datadog: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * One page, "Connection and sync", read-only. The view is chosen from the `route` the Console sends in its host
 * context (the tail after /extensions/<slug>/):
 *   accounts/:account_id/monitors    -> ConnectionSync   (:account_id is the Datadog site, e.g. us1)
 * Connecting, rotating keys and disconnecting Datadog belong to the Console, not to this page.
 *
 * The look is the Console's (src/ui: tokens, Button, Pill, Panel, Stat, EmptyState). Calls to this extension's API go
 * through the Console (`host.api`), which makes them as the operator; the iframe holds no token.
 */

import { useCallback, useEffect, useState, type FC } from "react";
import { ApiError, type Host } from "./ui/host.ts";
import { Button, EmptyState, Loading, Notice, PageHeader, Panel, Pill, Stat } from "./ui/kit.tsx";

export type ConsoleRouteProps = {
  host: Host;
  params: Record<string, string>;
};

type ConsoleRouteMap = Record<string, FC<ConsoleRouteProps>>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Connection and sync
// ---------------------------------------------------------------------------

/** Mirrors `SyncStatusView` in src/bff.ts. Times are epoch seconds. */
type SyncStatusData = {
  site: string;
  installed_at?: number;
  last_event_at?: number;
  last_health_check_at?: number;
  last_monitor_sync_at?: number;
  monitor_count: number;
  lag_monitors: number;
  last_sync_failed: boolean;
};

type PageState =
  | { status: "loading" }
  | { status: "loaded"; data: SyncStatusData }
  | { status: "empty" }
  | { status: "error"; message: string };

/** A 404 means no sync row exists yet: an empty state, not an error. Anything else stays an error. */
export function _stateForLoadError(e: unknown): PageState {
  if (e instanceof ApiError && e.status === 404) return { status: "empty" };
  return { status: "error", message: errorText(e) };
}

export function _fmtEpoch(ts?: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

/** True when no site is selected: the page must make no API call and show the empty state. */
export function _needsSelection(id: string | undefined): boolean {
  return !id || id.trim() === "";
}

/** Path of the status call for one site. */
export function _statusPath(site: string): string {
  return `/sync/status?account_id=${encodeURIComponent(site)}`;
}

const num = (n: number): string => n.toLocaleString();

const ConnectionSync: FC<ConsoleRouteProps> = ({ host, params }) => {
  const site = params["account_id"] ?? "";
  const [page, setPage] = useState<PageState>({ status: "loading" });

  const load = useCallback(async () => {
    if (_needsSelection(site)) return;
    setPage({ status: "loading" });
    try {
      const r = await host.api<SyncStatusData>("GET", _statusPath(site));
      setPage({ status: "loaded", data: r.data });
    } catch (e) {
      setPage(_stateForLoadError(e));
    }
  }, [host, site]);

  useEffect(() => {
    void load();
  }, [load]);

  if (_needsSelection(site)) {
    return (
      <main className="k9o-page">
        <PageHeader title="Datadog: connection and sync" />
        <EmptyState title="No site selected" description="Open one from the Console to see its connection and sync state." />
      </main>
    );
  }

  const d = page.status === "loaded" ? page.data : null;

  return (
    <main className="k9o-page">
      <PageHeader
        title="Datadog: connection and sync"
        sub={<>Site <code>{site}</code></>}
        actions={<Button variant="secondary" loading={page.status === "loading"} onClick={load}>Refresh</Button>}
      />

      {page.status === "error" && <Notice variant="danger" title="Couldn't load the connection state">{page.message}</Notice>}
      {page.status === "loading" && <Loading>Loading connection state…</Loading>}
      {page.status === "empty" && (
        <EmptyState title="No sync recorded yet" description="This connection has not synced yet." />
      )}

      {d && (
        <>
          <div className="k9o-row">
            <Pill variant={d.last_sync_failed ? "danger" : "success"}>{d.last_sync_failed ? "Last sync failed" : "Connected"}</Pill>
            {d.lag_monitors > 0 && <Pill variant="warning">{num(d.lag_monitors)} monitors behind</Pill>}
          </div>

          {d.last_sync_failed && <Notice variant="danger" title="The last monitor sync failed">Check the connection and the Datadog keys. The error detail is in the audit log.</Notice>}

          <div className="k9o-stats">
            <Stat label="Monitors mirrored" value={num(d.monitor_count)} />
            <Stat label="Monitors behind" value={num(d.lag_monitors)} />
          </div>

          <Panel title="Connection" description="Read-only. Connecting and disconnecting happen in the Console.">
            <div className="k9o-stats">
              <Stat text label="Datadog site" value={<code>{d.site}</code>} />
              <Stat text label="Connected" value={_fmtEpoch(d.installed_at)} />
              <Stat text label="Last health check" value={_fmtEpoch(d.last_health_check_at)} />
            </div>
          </Panel>

          <Panel title="Sync" description="Monitor state is mirrored into this project's tables on a schedule.">
            <div className="k9o-stats">
              <Stat text label="Last monitor sync" value={_fmtEpoch(d.last_monitor_sync_at)} />
              <Stat text label="Last event received" value={_fmtEpoch(d.last_event_at)} />
            </div>
          </Panel>
        </>
      )}
    </main>
  );
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const CONSOLE_ROUTES_MAP: ConsoleRouteMap = {
  "/extensions-admin/datadog/accounts/:account_id/monitors": ConnectionSync,
};

export type ResolvedRoute = { view: "sync"; params: Record<string, string> };

const SYNC_ROUTE = /^accounts\/([^/]+)\/monitors$/;

/**
 * Picks the view from the host's route string (leading and trailing slashes ignored). The only page this iframe serves
 * is the connection and sync page; an empty or unknown route shows it too (with no site), because the Console owns the
 * install flow.
 */
export function resolveRoute(route: string | undefined): ResolvedRoute {
  const clean = (route ?? "").replace(/^\/+|\/+$/g, "");
  const m = SYNC_ROUTE.exec(clean);
  if (m) {
    try {
      return { view: "sync", params: { account_id: decodeURIComponent(m[1] ?? "") } };
    } catch {
      /* malformed escape: fall through to the default */
    }
  }
  return { view: "sync", params: {} };
}

export { ConnectionSync };
export type { SyncStatusData };
