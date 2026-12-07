/**
 * k9o-datadog — audit event type constants.
 *
 * All extension-emitted audit events use the `extension.datadog.*` namespace.
 * These are the canonical event types; callers pass them to
 * `k9o.audit.emit(AUDIT_EVENTS.<KEY>, payload)`.
 *
 * Audit-vs-telemetry discipline:
 *   - Per-metric submission NOT in audit ledger by default
 *     (covered by aggregate summary when `audit_metric_submission_enabled` flag is true)
 *   - Per-query NOT in audit ledger (telemetry; surfaced via Console analytics)
 */
export const AUDIT_EVENTS = {
  // Install lifecycle
  INSTALL_COMPLETED: "extension.datadog.install.completed",
  INSTALL_REMOVED: "extension.datadog.install.removed",
  INSTALL_KEY_ROTATED: "extension.datadog.install.key_rotated",

  // Webhook signature (opt-in path)
  WEBHOOK_SIGNATURE_VALID: "extension.datadog.webhook.signature_valid",
  WEBHOOK_SIGNATURE_INVALID: "extension.datadog.webhook.signature_invalid",

  // Outbound API (monitor mutations + metric submissions where MC applies)
  OUTBOUND_API_PROPOSED: "extension.datadog.outbound_api.proposed",
  OUTBOUND_API_APPLIED: "extension.datadog.outbound_api.applied",
  OUTBOUND_API_REJECTED: "extension.datadog.outbound_api.rejected",
  OUTBOUND_API_FAILED: "extension.datadog.outbound_api.failed",

  // Monitor state (derived from sync tick delta-diff)
  MONITOR_STATE_CHANGED: "extension.datadog.monitor.state_changed",

  // Monitor mutation lifecycle
  MONITOR_CREATED: "extension.datadog.monitor.created",
  MONITOR_UPDATED: "extension.datadog.monitor.updated",
  MONITOR_DELETED: "extension.datadog.monitor.deleted",
  MONITOR_MUTED: "extension.datadog.monitor.muted",
  MONITOR_UNMUTED: "extension.datadog.monitor.unmuted",

  // Alert received (opt-in webhook ingress)
  ALERT_RECEIVED: "extension.datadog.alert.received",

  // Sync tick lifecycle
  SYNC_MONITOR_PULL_STARTED: "extension.datadog.sync.monitor_pull_started",
  SYNC_MONITOR_PULL_COMPLETED: "extension.datadog.sync.monitor_pull_completed",
  SYNC_MONITOR_PULL_FAILED: "extension.datadog.sync.monitor_pull_failed",

  // Metric submission aggregate (opt-in; high-volume guard)
  METRICS_SUBMITTED_AGGREGATE: "extension.datadog.metrics.submitted_aggregate",
} as const;

export type AuditEventType = (typeof AUDIT_EVENTS)[keyof typeof AUDIT_EVENTS];
