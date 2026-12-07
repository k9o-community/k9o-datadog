# Datadog API reference

Every route, table, flag and error of Datadog. For orientation, see the [README](README.md).

URL of the route: `<gateway-url>/@<project-slug>/extensions/datadog/api<path>`, where `<path>` is the route path as listed below. The route takes `Authorization: Bearer <operator-token>` and the role `PROJECT_VIEWER` or higher.

An error answer is `{ "code", "message" }`.

## Contents

1. [Functions](#1-functions)
2. [Routes](#2-routes)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

One function, `host` (Bun, sandbox tier, `function/main.ts`), serves the Console route `GET /sync/status`. It registers no lifecycle hook and no webhook ingress.

## 2. Routes

### `GET /sync/status`

Handle method: `sync.status`

Returns the connection and monitor-sync state of one Datadog site, from the `datadog_sync_state` row of that site. It makes no Datadog call.

| | |
|---|---|
| Called by | operator token; the Console **Datadog: connection and sync** page |
| Needs | `PROJECT_VIEWER` or higher, in the project |
| Idempotent | yes (read only) |
| Limits | none set by the extension |

**Input** (query)

| Field | Type | Required | Notes |
|---|---|---|---|
| `account_id` | string | yes | The site id (`us1`, `us3`, `us5`, `eu1`, `ap1`), matched exactly against `site`. Leading and trailing spaces are removed; empty is refused. |

**Output** (`200`). Times are unix seconds.

| Field | Type | Notes |
|---|---|---|
| `site` | string | As asked. |
| `installed_at` | integer | `installed_at` of the row. Absent when empty. |
| `last_event_at` | integer | `last_event_at`. Absent when empty. |
| `last_health_check_at` | integer | `last_health_check`. Absent when empty. |
| `last_monitor_sync_at` | integer | `last_monitor_sync_at`. Absent when empty. |
| `monitor_count` | integer | `monitor_count`; `0` when empty or negative. |
| `lag_monitors` | integer | `lag_monitors`; `0` when empty or negative. |
| `last_sync_failed` | boolean | `true` when `last_error` holds text. The text is not returned. |

The route reads eight columns by name: `site`, `installed_at`, `last_event_at`, `last_health_check`, `last_monitor_sync_at`, `lag_monitors`, `monitor_count`, `last_error`. Nothing else on the row is read.

**Errors**

| Code | Status | When | What to do |
|---|---|---|---|
| `invalid_request` | 400 | `account_id` is missing or empty. | Pass `account_id`. |
| `not_found` | 404 | `datadog_sync_state` has no row for the site. | Check the id. |

**Example**: `snippets/illustrative/get-sync-status.ts` (SDK), `snippets/illustrative/get-sync-status.sh` (curl), `snippets/illustrative/check-sync-health.ts` (SDK), `snippets/illustrative/check-sync-health.sh` (curl)

## 3. Tables

One table of the extension in your project, created by the one initial migration, `20260516000001_init`. The route reads it and writes none.

| Table | Key | Columns |
|---|---|---|
| `datadog_sync_state` | `site` | `installed_at` (timestamp, default now), `last_event_id` (nullable), `last_event_at` (nullable), `last_health_check` (nullable), `last_monitor_sync_at` (nullable), `lag_monitors` (integer, default `0`), `last_error` (nullable), `monitor_count` (integer, default `0`). |

Only the extension reads and writes it. There is no retention rule; the extension deletes no row.

## 4. Schedules

None. The extension declares no cron expression and no background step.

## 5. Settings

None. The manifest declares ten boolean feature flags. The route reads none of them, so a change has no effect.

| Flag | Default | Scope |
|---|---|---|
| `metric_submission_enabled` | `true` | project |
| `log_submission_enabled` | `false` | project |
| `event_submission_enabled` | `true` | project |
| `query_passthrough_enabled` | `true` | project |
| `monitor_management_enabled` | `true` | project |
| `monitor_alert_webhook_enabled` | `false` | project |
| `transparency_anchor_emit_enabled` | `false` | project |
| `custody_mode_mandatory` | `false` | project |
| `mc_production_monitor_delete_always_gated` | `true` | extension |
| `audit_metric_submission_enabled` | `false` | project |

## 6. Events the extension writes

None. The function writes no audit event and triggers no workflow.

## 7. Errors

| Code | Status | Meaning | Retry |
|---|---|---|---|
| `invalid_request` | 400 | `account_id` is missing or empty. | After a fix. |
| `not_found` | 404 | No `datadog_sync_state` row for the site. | Once a row exists. |

The gateway answers `K9O_UNAUTHORIZED` and `K9O_FORBIDDEN` before a request reaches the extension.
