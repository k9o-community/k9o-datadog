/**
 * k9o-datadog — Datadog observability integration.
 *
 * Pattern B (Anchor-class): API key + Application key auth (no OAuth flow;
 * Datadog issues per-org API keys and per-user Application keys). Opt-in
 * monitor-alert webhook ingress with HMAC-SHA256 `X-Datadog-Signature`
 * verification. Primary data flow is pull-based queries + push-based outbound
 * metric/log/event submissions. Background monitor-state mirror via periodic
 * sync tick. Multi-site (US1/US3/US5/EU1/AP1; site locked at install).
 *
 * Surfaces:
 *   - Console UI — one read-only "Connection and sync" page, framed as an iframe.
 *     (built by `bun run build:iframe`; the Console owns connect/install)
 *   - Runtime API `/api/datadog` — install / key-rotation / outbound submissions /
 *     queries / monitor CRUD / opt-in webhook receiver / sync state.
 *     (OpenAPI spec at ./openapi.yaml)
 *   - Background logic (WASM) — scheduled monitor-state sync + derived
 *     monitor.state_changed events.
 *
 * Schema (k9o_<proj_id>_ext_datadog):
 *   - datadog_sync_state: per-account install state + site + key cipher refs + sync cursor
 */

import type { Manifest } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

// ---------------------------------------------------------------------------
// Feature flags
//
// The local type mirrors the FeatureFlagDeclaration shape of
// k9o-extensions v2.0.51.
// ManifestWithFeatureFlags extends Manifest until plugin-sdk adds the field.
//
// v2-launch: boolean `default` only. Number flags (max_accounts_per_project,
// outbound_api_rate_limit_per_minute, monitor_sync_cadence_seconds,
// max_metric_submissions_per_minute, mc_outbound_threshold_monitor_deletes_per_hour)
// are extension-internal config constants; not
// feature_flags[] entries.
// ---------------------------------------------------------------------------

type FeatureFlagScope = "project" | "extension" | "runtime";

type FeatureFlagDeclaration = {
  /** snake_case identifier; matches runtime read at config.featureFlags.<key>. */
  readonly key: string;
  /** Boolean default at v2 launch; non-boolean types deferred to v2.x. */
  readonly default: boolean;
  /** Non-empty human-readable description; rendered in Console flag-config UI. */
  readonly description: string;
  /**
   * project  = customer-overridable per install (Console toggle).
   * extension = extension-author default only (Console read-only badge).
   * runtime   = platform-tier-injected (Console diagnostic; v2 launch: same as extension).
   */
  readonly scope: FeatureFlagScope;
};

type ManifestWithFeatureFlags = Manifest & {
  feature_flags?: readonly FeatureFlagDeclaration[];
};

export const manifest: ManifestWithFeatureFlags = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "datadog",
  name: "Datadog",
  version: "1.4.9",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },
  description:
    "Shows the connection and monitor-sync state of one connected Datadog site on a read-only Console page: when it was connected, when its health and monitors were last checked, how many monitors are mirrored and how many are behind. Reads only this extension's own project table.",
  permissions: [
    // No documents, collections, attributes or webhooks grants. This release ships no function, so nothing calls them; a webhook subscription needs a declared verification scheme and a handler first.
    // 1.4.1: the sync status function reads datadog_sync_state through the tables client, so the release needs this grant.
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
  ],
  external_endpoints: [
    {
      method: "GET",
      path: "/sync/status",
      auth: "operator-jwt",
      min_role: "PROJECT_VIEWER",
      description: "Connection and monitor-sync state of one connected Datadog site for the Console page. Makes no Datadog call.",
    },
  ],
  surfaces: {
    console: {
      // The Console frames one read-only page, "Connection and sync" (`bun run build:iframe` → static/iframe/console/).
      // Connect and install belong to the Console.
      routes: ["/extensions-admin/datadog/accounts/:account_id/monitors"],
      // `bundle` stays because the SDK's ConsoleSurface type requires it (as in k9o-stripe); nothing builds it any more.
      bundle: "./dist/console.js",
      iframe_path: "iframe/console/index.html",
    },
    // `function` names the sandbox function that serves the Console's BFF route.
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Serves the Console's read-only sync status route; stateless, reads datadog_sync_state.",
        },
      ],
    },
  },
  schema: {
    tables: ["datadog_sync_state"],
    migrations: "./migrations/",
  },
  // Personal data, one entry per table. datadog_sync_state holds the connection and sync state of one Datadog site
  // (site id, timestamps, counts, the last error text): no person is recorded. The monitor and webhook-event tables are gone:
  // nothing in the packaged function wrote them and no served route read them.
  personal_data: [{ table: "datadog_sync_state", no_personal_data: true }],
  attribution: {
    built_by: "kilimanjaro",
    // attribution.class is not declared.
  },
  // Boolean feature_flags.
  // 10 boolean flags declared below. 5 number flags (max_accounts_per_project,
  // outbound_api_rate_limit_per_minute, monitor_sync_cadence_seconds,
  // max_metric_submissions_per_minute, mc_outbound_threshold_monitor_deletes_per_hour)
  // are extension-internal config — non-boolean feature_flags[] deferred to v2.x.
  feature_flags: [
    {
      key: "metric_submission_enabled",
      default: true,
      description:
        "Allow outbound metric submissions to Datadog. Disable to block all metric submissions from this install. Nothing in the extension reads this flag.",
      scope: "project",
    },
    {
      key: "log_submission_enabled",
      default: false,
      description:
        "Allow outbound log submissions to the Datadog Logs surface. Off by default; enable for installs that route structured log events through Datadog. Nothing in the extension reads this flag.",
      scope: "project",
    },
    {
      key: "event_submission_enabled",
      default: true,
      description:
        "Allow outbound Datadog event submissions (deploy markers, business events, alarm correlation). Disable to block all event submissions from this install. Nothing in the extension reads this flag.",
      scope: "project",
    },
    {
      key: "query_passthrough_enabled",
      default: true,
      description:
        "Allow callers to query Datadog metric series, logs, and events. Disable to block all pull-based query operations from this install. Nothing in the extension reads this flag.",
      scope: "project",
    },
    {
      key: "monitor_management_enabled",
      default: true,
      description:
        "Allow callers to create, update, mute, unmute, and delete Datadog monitors. Disable to make the monitor surface read-only. Nothing in the extension reads this flag.",
      scope: "project",
    },
    {
      key: "monitor_alert_webhook_enabled",
      default: false,
      description:
        "Subscribe to Datadog monitor-alert webhooks. Enable only when you have configured the Datadog-side webhook target; the extension verifies each delivery via shared-secret HMAC. Nothing in the extension reads this flag.",
      scope: "project",
    },
    {
      key: "transparency_anchor_emit_enabled",
      default: false,
      description:
        "Include per-install events in the platform transparency anchor chain-hash. Off by default; opt-in per org. Nothing in the extension reads this flag.",
      scope: "project",
    },
    {
      key: "custody_mode_mandatory",
      default: false,
      description:
        "Require BYOK/HYOK key-custody mode for the API key and Application key stored by this extension. Enable to enforce org-level sovereign key custody. Nothing in the extension reads this flag.",
      scope: "project",
    },
    {
      key: "mc_production_monitor_delete_always_gated",
      default: true,
      description:
        "When true, deleting a Datadog monitor tagged env:prod* always enters the approval review queue regardless of the hourly delete-rate threshold. Safety gate — disable only with explicit ops approval. Nothing in the extension reads this flag.",
      scope: "extension",
    },
    {
      key: "audit_metric_submission_enabled",
      default: false,
      description:
        "Emit a per-submission audit-ledger entry for every individual metric batch submitted to Datadog. Very high volume — off by default. Enable for regulatory or compliance contexts that require per-call audit trails. Nothing in the extension reads this flag.",
      scope: "project",
    },
  ] satisfies readonly FeatureFlagDeclaration[],

  listing: {
    tagline: "Datadog connection and monitor-sync state in the Console.",
    description: `**Datadog connection and monitor-sync state for Kilimanjaro.** The extension serves one read-only route, \`GET /sync/status\`, and the Console page **Datadog: connection and sync** that shows it. For one connected Datadog site (US1, US3, US5, EU1 or AP1) it returns when the site was connected, when its health and monitors were last checked, the monitor count, the number of monitors behind, and whether the last monitor sync failed. It reads one row of this extension's own \`datadog_sync_state\` table, makes no Datadog call, and returns no keys, tokens or error text.

The extension creates one table in your project, \`datadog_sync_state\`. The route answers \`404 not_found\` for a site that has no \`datadog_sync_state\` row. The served function only reads that table and writes no row.`,
    categories_secondary: ["observability", "monitoring", "infrastructure"],
    keywords: ["datadog", "monitoring", "observability", "sync-status", "console"],
    documentation_url: "https://github.com/k9o-community/k9o-datadog/docs/",
    // videoUrl unset (not set)
  } as Manifest["listing"] & {
    readonly appIconUrl?: string;
    readonly bannerUrl?: string;
    readonly previewUrls?: readonly string[];
  },
};
