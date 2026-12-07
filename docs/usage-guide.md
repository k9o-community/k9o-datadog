# Datadog usage guide

Tasks, in the order you do them. The route is in the [API reference](api-reference.md); the placeholders are in the [README](README.md#8-placeholders). The calls need the `PROJECT_VIEWER` role or higher. A handle method sends one request to the extension's declared route, with the caller's credential, and the gateway admits operator sessions only.

| Placeholder | Meaning |
|---|---|
| `<datadog-site>` | The site id of a `datadog_sync_state` row: `us1`, `us3`, `us5`, `eu1` or `ap1`. |

## Contents

1. [Read the sync state of a site](#1-read-the-sync-state-of-a-site)
2. [Check sync health](#2-check-sync-health)
3. [Use the Console page](#3-use-the-console-page)

## 1. Read the sync state of a site

**Goal**: get the connection times, monitor count and sync flags of one Datadog site.

**Before you start**: the extension is enabled, so its tables exist, and `datadog_sync_state` has a row for the site.

1. Call `sync.status` on the extension's handle with `accountId: "<datadog-site>"`. It is the route `GET /sync/status`.

`snippets/illustrative/get-sync-status.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const datadog = k9o.extensions.get("datadog");

try {
  // Read the connection and monitor-sync state of one Datadog site.
  const state = await datadog.sync.status({ query: { account_id: "<datadog-site>" } });
  // Times are unix seconds; a time that was never set is absent.
  console.log(state.site, state.monitor_count, state.lag_monitors, state.last_sync_failed, state.last_monitor_sync_at);
} catch (error) {
  // A refused call rejects, for example not_found when no datadog_sync_state row exists for this site,
  // or invalid_request when account_id is missing or empty.
  console.log(`Datadog call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/get-sync-status.sh`

```bash
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X GET "<gateway-url>/@<project-slug>/extensions/datadog/api/sync/status?account_id=<datadog-site>" \
  -H "Authorization: Bearer <operator-token>"
```

**Check**: `200` with `site`, `monitor_count`, `lag_monitors` and `last_sync_failed`, and the times the row holds (`installed_at`, `last_event_at`, `last_health_check_at`, `last_monitor_sync_at`). A time the row does not hold is absent.

**When it goes wrong**: `404 not_found` (no `datadog_sync_state` row for that site; the function the extension serves does not create it); `400 invalid_request` (no `account_id`).

**Next**: task 2.

## 2. Check sync health

**Goal**: see whether the last monitor sync failed or monitors are behind.

**Before you start**: task 1 answers `200`.

1. Read `last_sync_failed`: `true` when the row's `last_error` holds text. The text is never returned.
2. Read `lag_monitors`, the number of monitors the last sync did not reach, and `last_monitor_sync_at`.

`snippets/illustrative/check-sync-health.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const datadog = k9o.extensions.get("datadog");

try {
  // Read the sync state and report whether the last monitor sync failed or monitors are behind.
  const state = await datadog.sync.status({ query: { account_id: "<datadog-site>" } });
  // last_sync_failed is a flag only: the error text is never returned.
  const needsAttention = state.last_sync_failed || state.lag_monitors > 0;
  console.log({ needsAttention, last_sync_failed: state.last_sync_failed, lag_monitors: state.lag_monitors, last_monitor_sync_at: state.last_monitor_sync_at });
} catch (error) {
  console.log(`Datadog call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/check-sync-health.sh`

```bash
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X GET "<gateway-url>/@<project-slug>/extensions/datadog/api/sync/status?account_id=<datadog-site>" \
  -H "Authorization: Bearer <operator-token>"
```

**Check**: `last_sync_failed` is `false` and `lag_monitors` is `0`.

**When it goes wrong**: the route reports what the row holds. It does not run a sync, clear an error or contact Datadog; whatever writes `datadog_sync_state` owns those values.

**Next**: task 3.

## 3. Use the Console page

**Goal**: read the same state in the Console.

1. Open the extension's page for a site (`/extensions-admin/datadog/accounts/:account_id/monitors`).
2. Read the pills: **Connected** or **Last sync failed**, and `N monitors behind` when `lag_monitors` is above `0`.
3. Press **Refresh** to read again.

**Check**: the **Monitors mirrored** and **Monitors behind** tiles, the **Connection** panel (site, connected time, last health check) and the **Sync** panel (last monitor sync, last event received) match task 1.

**When it goes wrong**: "No sync recorded yet" is a `404` from the route (no row). "No site selected" means the page was opened without a site id. The page is read-only; it has no connect, disconnect or action control.

