/**
 * k9o-datadog — feature flag accessor.
 *
 * Extension code reads `config.featureFlags.<key>` only — never tier names.
 * Feature flags are injected into the
 * sandbox context as `featureFlags` once the platform SDK type amendment lands.
 * Until then, this module reads from the sandbox context with defaults.
 *
 * Defaults are reproduced here as the single source of
 * truth — guards downstream code from reading raw env vars.
 */

export type FeatureFlags = {
  /** Max Datadog accounts per project. Default: 1 */
  max_accounts_per_project: number;
  /** Per-account outbound rate-limit per minute; -1 = Datadog-side limit applies. Default: 300 */
  outbound_api_rate_limit_per_minute: number;
  /** Outbound metric submission enabled. Default: true */
  metric_submission_enabled: boolean;
  /** Outbound log submission enabled (tier-gated). Default: false */
  log_submission_enabled: boolean;
  /** Outbound event submission enabled. Default: true */
  event_submission_enabled: boolean;
  /** Metrics/Logs/Events query passthrough enabled. Default: true */
  query_passthrough_enabled: boolean;
  /** Monitor CRUD primitive enabled. Default: true */
  monitor_management_enabled: boolean;
  /** Background monitor-mirror sync cadence in seconds; -1 = sync disabled. Default: 120 */
  monitor_sync_cadence_seconds: number;
  /** Subscribe to Datadog monitor-alert webhooks (opt-in). Default: false */
  monitor_alert_webhook_enabled: boolean;
  /** Per-account metric submission rate ceiling per minute. Default: 10000 */
  max_metric_submissions_per_minute: number;
  /** Per-install chain-hash inclusion (Transparency Anchor). Default: false */
  transparency_anchor_emit_enabled: boolean;
  /** API + App key custody-mode (BYOK/HYOK) REQUIRED. Default: false */
  custody_mode_mandatory: boolean;
  /** Per-account monitor-delete rate that triggers MC-gating per hour. Default: 5 */
  mc_outbound_threshold_monitor_deletes_per_hour: number;
  /**
   * When true: delete-monitor on monitor with env:prod tag enters MC regardless
   * of rate. Default: true
   */
  mc_production_monitor_delete_always_gated: boolean;
  /**
   * Opt-in per-metric-submission audit-ledger entries. Very high volume;
   * default off. Default: false
   */
  audit_metric_submission_enabled: boolean;
};

/** Defaults — used when sandbox context does not inject feature flags. */
export const FEATURE_FLAG_DEFAULTS: FeatureFlags = {
  max_accounts_per_project: 1,
  outbound_api_rate_limit_per_minute: 300,
  metric_submission_enabled: true,
  log_submission_enabled: false,
  event_submission_enabled: true,
  query_passthrough_enabled: true,
  monitor_management_enabled: true,
  monitor_sync_cadence_seconds: 120,
  monitor_alert_webhook_enabled: false,
  max_metric_submissions_per_minute: 10_000,
  transparency_anchor_emit_enabled: false,
  custody_mode_mandatory: false,
  mc_outbound_threshold_monitor_deletes_per_hour: 5,
  mc_production_monitor_delete_always_gated: true,
  audit_metric_submission_enabled: false,
};

/**
 * getFeatureFlags — returns the effective feature flag set for this install.
 *
 * `raw` is the `featureFlags` bag injected by the platform sandbox context
 * (read as
 * `config.featureFlags`). Any unrecognised or missing key
 * falls back to the default.
 */
export function getFeatureFlags(
  raw: Record<string, unknown> = {},
): FeatureFlags {
  function bool(key: keyof FeatureFlags): boolean {
    const v = raw[key];
    if (v === undefined) return FEATURE_FLAG_DEFAULTS[key] as boolean;
    return Boolean(v);
  }
  function num(key: keyof FeatureFlags): number {
    const v = raw[key];
    if (v === undefined || v === null) return FEATURE_FLAG_DEFAULTS[key] as number;
    const n = Number(v);
    return Number.isFinite(n) ? n : (FEATURE_FLAG_DEFAULTS[key] as number);
  }

  return {
    max_accounts_per_project: num("max_accounts_per_project"),
    outbound_api_rate_limit_per_minute: num("outbound_api_rate_limit_per_minute"),
    metric_submission_enabled: bool("metric_submission_enabled"),
    log_submission_enabled: bool("log_submission_enabled"),
    event_submission_enabled: bool("event_submission_enabled"),
    query_passthrough_enabled: bool("query_passthrough_enabled"),
    monitor_management_enabled: bool("monitor_management_enabled"),
    monitor_sync_cadence_seconds: num("monitor_sync_cadence_seconds"),
    monitor_alert_webhook_enabled: bool("monitor_alert_webhook_enabled"),
    max_metric_submissions_per_minute: num("max_metric_submissions_per_minute"),
    transparency_anchor_emit_enabled: bool("transparency_anchor_emit_enabled"),
    custody_mode_mandatory: bool("custody_mode_mandatory"),
    mc_outbound_threshold_monitor_deletes_per_hour: num("mc_outbound_threshold_monitor_deletes_per_hour"),
    mc_production_monitor_delete_always_gated: bool("mc_production_monitor_delete_always_gated"),
    audit_metric_submission_enabled: bool("audit_metric_submission_enabled"),
  };
}
