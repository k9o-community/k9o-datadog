# Datadog

Datadog shows the connection and monitor-sync state of one connected Datadog site: when it was connected, when its health and monitors were last checked, how many monitors are mirrored and how many are behind. It reads one row of its own table in your project and calls no outside host.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Enable the extension in your project. It creates its table from its migrations and takes no configuration ([section 4](#4-install-and-configure)).
2. Use an operator token with the `PROJECT_VIEWER` role or higher ([section 3](#3-requirements)).
3. Install the client: `npm install @k9o/core`.

Read the sync state of a site through the extension's handle.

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

The call returns the fields listed in the [API reference](api-reference.md#2-routes) when `datadog_sync_state` has a row for `<datadog-site>`, and is refused with `not_found` when it has none. The [usage guide](usage-guide.md#1-read-the-sync-state-of-a-site) goes through the calls and the Console page. More files are in [snippets/](snippets/).

## 2. What it does and does not do

It does:

- Answer `GET /sync/status?account_id=<datadog-site>` with the site, the connection and last-check times, the monitor count, the number of monitors behind, and whether the last monitor sync failed.
- Show the same data on a read-only Console page, **Datadog: connection and sync**, with a Refresh button.
- Create one table in your project (section 6), `datadog_sync_state`, and read it.

It does not:

- Connect a Datadog account or hold a key. The function it serves has no install, uninstall or key-rotation route, so it never writes `datadog_sync_state`. The route answers `404 not_found` for a site that has no row there.
- Submit metrics, logs or events, query Datadog, or create, update, mute, unmute or delete monitors. `openapi.yaml` lists these routes; the function handles none of them.
- Mirror monitors on a schedule or trigger a sync. It declares no background step and keeps no monitor table.
- Receive Datadog monitor-alert webhooks. The manifest declares no webhook ingress and no webhook grant, and no table stores webhook events.
- Read any feature flag. The ten flags in the manifest change nothing the extension does.
- Return keys, tokens or error text. The route reads an allowlist of eight columns; a failed sync shows as the flag `last_sync_failed`.

## 3. Requirements

- An operator token with the `PROJECT_VIEWER` role or higher.
- The extension's table grants on its own tables (`read` and `schema` on `_self`), which the manifest declares.
- A row in `datadog_sync_state` for the site you ask about. The route reads it whatever wrote it.
- `@k9o/core`, the client the Quick start example imports.

## 4. Install and configure

Enabling the extension creates the tables from its migrations. It has no settings and takes no configuration. The manifest declares ten boolean feature flags; the route reads none of them. See the [API reference](api-reference.md#5-settings).

The route is served at `<gateway-url>/@<project-slug>/extensions/datadog/api<path>`, with an operator token and the `PROJECT_VIEWER` role or higher: `GET /sync/status`. The Console page is framed at `/extensions-admin/datadog/accounts/:account_id/monitors`. See the [API reference](api-reference.md).

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| `404 not_found` | `datadog_sync_state` has no row for that `account_id`. | Check the site id. The function never writes the row. |
| `400 invalid_request` | `account_id` is missing or empty. | Pass `?account_id=`. |
| Console: "No sync recorded yet" | The route answered `404`. | As for `404 not_found`. |
| Console: "No site selected" | The page was opened without a site id. | Open it from the Console. |
| `K9O_UNAUTHORIZED`, `K9O_FORBIDDEN` | The gateway refused the token or role. | Use an operator token with `PROJECT_VIEWER` or higher. |

## 6. What it stores and where it sends data

**Stores**, in one table of your project, `datadog_sync_state`: the site id, connection and check times, monitor counts and the last sync failure. It holds no personal data. The served function only reads it; it writes no row.

**Sends**: nothing. The function makes no outbound request, and no vendor hostname is called.

## 7. Limits

| Limit | Value |
|---|---|
| Rows read per call | one `datadog_sync_state` row, the one whose `site` equals `account_id` |
| Columns returned | eight, from an allowlist |
| Calls per route | no limit set by the extension |

## 8. Placeholders

| Placeholder | Meaning | Where to find it |
|---|---|---|
| `<gateway-url>`, `<project-slug>` | The project's gateway URL and slug. | Given by the platform for your project. |
| `<org-slug>` | The slug of your organization. | Given by the platform for your project. |
| `K9O_API_KEY` | An API key of your project, read from the environment variable of that name. | Given by the platform for your project. |
| `<operator-token>` | An operator token. | Issued to an operator of your project. |
| `<datadog-site>` | The site id, the `site` column of `datadog_sync_state`: `us1`, `us3`, `us5`, `eu1` or `ap1`. | The `site` column of the table. |

## 9. Where to go next

- [Usage guide](usage-guide.md): read the state, check sync health, use the Console page.
- [API reference](api-reference.md): the route, tables, flags and errors.
- [Snippets](snippets/): the code files the pages quote.
