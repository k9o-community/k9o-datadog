/**
 * k9o-datadog — extension entrypoint.
 *
 * Composes auth.ts + webhook.ts + errors.ts + outbound.ts + sync.ts +
 * rotation.ts + config.ts + audit-events.ts into the full K9O runtime surface.
 *
 * Install flow:
 *   1. Operator POSTs to /api/datadog/install with { api_key, app_key, site,
 *      optionally webhook_secret + monitor_alert_webhook_enabled }.
 *   2. Extension validates credential shape, encrypts api_key + app_key via Kibo
 *      (and webhook_secret when opt-in webhook is enabled).
 *   3. Smoke test: GET /api/v1/validate confirms API key reachability (default ON).
 *   4. Emits extension.datadog.install.completed audit event.
 *
 * Webhook flow (opt-in — only when monitor_alert_webhook_enabled flag is true):
 *   1. Gateway substrate verifies HMAC-SHA256 before routing to this handler.
 *   2. normaliseWebhook → audit event; nothing is stored.
 *   3. Emit alert.received audit event; fire Pathmaker workflow trigger.
 *
 * Outbound API (metrics / logs / events / monitors):
 *   See src/outbound.ts — all methods gated by feature flags.
 *
 * Background sync:
 *   See src/sync.ts — syncMonitors() called by WASM background-logic tick.
 *
 * Key rotation:
 *   See src/rotation.ts — rotateKeys() for Architect-triggered credential refresh.
 *
 * Error codes: DATADOG_* extension-typed-binding namespace (src/errors.ts).
 * Audit events: extension.datadog.* namespace (src/audit-events.ts).
 */

import { createExtensionClient, type ExtensionClient } from "@k9o/extension-runtime";
import {
  apiBaseUrl,
  authHeaders,
  validateCredentialShape,
  type Credentials,
  type DatadogSite,
} from "./auth.ts";
import {
  verifyDatadogSignature,
  normaliseWebhook,
  extractMonitorRow,
  type NormalisedEvent,
} from "./webhook.ts";
import {
  DATADOG_ERROR_CODES,
  DatadogExtensionError,
} from "./errors.ts";
import { AUDIT_EVENTS } from "./audit-events.ts";
import { getFeatureFlags, FEATURE_FLAG_DEFAULTS, type FeatureFlags } from "./config.ts";
import {
  submitMetrics as _submitMetrics,
  submitLogs as _submitLogs,
  submitEvent as _submitEvent,
  queryMetrics as _queryMetrics,
  searchLogs as _searchLogs,
  searchEvents as _searchEvents,
  createMonitor as _createMonitor,
  getMonitor as _getMonitor,
  updateMonitor as _updateMonitor,
  deleteMonitor as _deleteMonitor,
  muteMonitor as _muteMonitor,
  unmuteMonitor as _unmuteMonitor,
  type MetricSeriesInput,
  type LogEntry,
  type MonitorCreateRequest,
  type MonitorUpdateRequest,
  type MonitorMutationResult,
} from "./outbound.ts";
import { syncMonitors as _syncMonitors, type MonitorSyncResult } from "./sync.ts";
import { rotateKeys as _rotateKeys, type RotateKeysPayload, type RotateKeysResult } from "./rotation.ts";

export type { NormalisedEvent } from "./webhook.ts";
export { DATADOG_ERROR_CODES, DatadogExtensionError } from "./errors.ts";
export type { DatadogErrorCode } from "./errors.ts";
export { AUDIT_EVENTS } from "./audit-events.ts";
export { getFeatureFlags, FEATURE_FLAG_DEFAULTS } from "./config.ts";
export type { FeatureFlags } from "./config.ts";
export type {
  MetricSeriesInput,
  MetricPoint,
  LogEntry,
  MonitorCreateRequest,
  MonitorUpdateRequest,
  MonitorMutationResult,
  MetricSeriesResult,
} from "./outbound.ts";
export type { MonitorSyncResult } from "./sync.ts";
export type { RotateKeysPayload, RotateKeysResult } from "./rotation.ts";

// ---------------------------------------------------------------------------
// Install payload types
// ---------------------------------------------------------------------------

export type InstallPayload = {
  credentials: Credentials;
  /** When true, publish opt-in monitor-alert webhook ingress route. */
  monitor_alert_webhook_enabled?: boolean;
  /** When true (default), call GET /api/v1/validate to confirm the API key is reachable. */
  smoke_test?: boolean;
  /** Feature flags override for this install (sandbox context injection path). */
  featureFlags?: Record<string, unknown>;
};

export type InstallResult = {
  installed: true;
  site: DatadogSite;
  smoke_test_ok: boolean | null;
  webhook_endpoint: string | null;
};

export type WebhookHandlePayload = {
  headers: Record<string, string | undefined>;
  /** Raw request body string — required verbatim for HMAC verification. */
  rawBody: string;
  /** Parsed JSON of rawBody — caller pre-parses to avoid double-parsing. */
  body: Record<string, unknown>;
};

export type WebhookHandleResult = {
  accepted: boolean;
  event?: NormalisedEvent;
  reason?: string;
};

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

type CipherRef = { ciphertext: string; keyId: string };

type InstallState = {
  site: DatadogSite;
  apiKeyCipher: CipherRef;
  appKeyCipher: CipherRef;
  webhookSecretCipher: CipherRef | null;
  monitorAlertWebhookEnabled: boolean;
  featureFlags: Record<string, unknown>;
};

let _state: InstallState | null = null;

/**
 * _resetStateForTests — nulls out module state without touching the client.
 * Test harnesses call this in beforeEach instead of uninstall() to avoid
 * triggering createExtensionClient() default-param resolution without env vars.
 */
export function _resetStateForTests(): void {
  _state = null;
}

// Re-export auth + webhook helpers for tests
export {
  verifyDatadogSignature,
  normaliseWebhook,
  extractMonitorRow,
  apiBaseUrl,
  authHeaders,
  validateCredentialShape,
};

async function loadCredentials(k9o: ExtensionClient): Promise<Credentials> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const [{ data: apiKeyData }, { data: appKeyData }] = await Promise.all([
    k9o.kibo.decrypt(_state.apiKeyCipher.ciphertext, _state.apiKeyCipher.keyId),
    k9o.kibo.decrypt(_state.appKeyCipher.ciphertext, _state.appKeyCipher.keyId),
  ]);
  return {
    api_key: apiKeyData.plaintext,
    app_key: appKeyData.plaintext,
    site: _state.site,
  };
}

function getFlags(): FeatureFlags {
  return getFeatureFlags(_state?.featureFlags ?? {});
}

// ---------------------------------------------------------------------------
// Install / Uninstall
// ---------------------------------------------------------------------------

/**
 * install — validate + encrypt + persist Datadog credentials.
 * Emits `extension.datadog.install.completed` audit event.
 */
export async function install(
  payload: InstallPayload,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<InstallResult> {
  validateCredentialShape(payload.credentials, {
    ...(payload.monitor_alert_webhook_enabled !== undefined
      ? { requireWebhookSecret: payload.monitor_alert_webhook_enabled }
      : {}),
  });
  const creds = payload.credentials;

  const encryptOps: Promise<{ data: CipherRef }>[] = [
    k9o.kibo.encrypt(creds.api_key, "datadog-api-key"),
    k9o.kibo.encrypt(creds.app_key, "datadog-app-key"),
  ];

  const hasWebhookSecret = payload.monitor_alert_webhook_enabled && creds.webhook_secret;
  if (hasWebhookSecret) {
    encryptOps.push(k9o.kibo.encrypt(creds.webhook_secret!, "datadog-webhook-secret"));
  }

  const encrypted = await Promise.all(encryptOps);
  const apiKeyEnc = encrypted[0]?.data;
  const appKeyEnc = encrypted[1]?.data;
  if (!apiKeyEnc || !appKeyEnc) throw new Error("kibo.encrypt returned no ciphertext");
  const secretEnc = hasWebhookSecret ? encrypted[2]?.data ?? null : null;

  _state = {
    site: creds.site,
    apiKeyCipher: { ciphertext: apiKeyEnc.ciphertext, keyId: apiKeyEnc.keyId },
    appKeyCipher: { ciphertext: appKeyEnc.ciphertext, keyId: appKeyEnc.keyId },
    webhookSecretCipher: secretEnc
      ? { ciphertext: secretEnc.ciphertext, keyId: secretEnc.keyId }
      : null,
    monitorAlertWebhookEnabled: payload.monitor_alert_webhook_enabled ?? false,
    featureFlags: payload.featureFlags ?? {},
  };

  let smokeTestOk: boolean | null = null;
  if (payload.smoke_test !== false) {
    const validateUrl = `${apiBaseUrl(creds.site)}/api/v1/validate`;
    const resp = await k9o.fetch(validateUrl, {
      method: "GET",
      headers: authHeaders(creds.api_key, creds.app_key),
    });
    smokeTestOk = resp.ok;
    if (!smokeTestOk) {
      const text = await resp.text().catch(() => "(unreadable)");
      throw new Error(`Datadog API key validation failed (${resp.status}): ${text}`);
    }
  }

  // Upsert sync_state row for this site
  await k9o.tables.upsert(
    "datadog_sync_state",
    {
      site: creds.site,
      lag_monitors: 0,
      monitor_count: 0,
    },
    { conflictTarget: ["site"] },
  );

  await k9o.audit.emit(AUDIT_EVENTS.INSTALL_COMPLETED, {
    site: creds.site,
    monitor_alert_webhook_enabled: _state.monitorAlertWebhookEnabled,
    smoke_test_ok: smokeTestOk,
  });

  const webhookEndpoint = _state.monitorAlertWebhookEnabled
    ? "/extensions/datadog/webhooks/monitor-alert"
    : null;

  return { installed: true, site: creds.site, smoke_test_ok: smokeTestOk, webhook_endpoint: webhookEndpoint };
}

/**
 * uninstall — clear module state.
 * Emits `extension.datadog.install.removed` audit event.
 */
export async function uninstall(
  k9o: ExtensionClient = createExtensionClient(),
): Promise<void> {
  const site = _state?.site ?? "unknown";
  _state = null;
  await k9o.audit.emit(AUDIT_EVENTS.INSTALL_REMOVED, { site });
}

// ---------------------------------------------------------------------------
// Key rotation
// ---------------------------------------------------------------------------

/**
 * rotateKeys — re-encrypt specified Datadog keys via Kibo.
 * Emits `extension.datadog.install.key_rotated` audit event.
 */
export async function rotateKeys(
  payload: RotateKeysPayload,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<RotateKeysResult> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");

  const { result, updatedCiphers } = await _rotateKeys(payload, _state, k9o);

  // Update module state with new cipher refs in-place
  if (updatedCiphers.apiKeyCipher) _state.apiKeyCipher = updatedCiphers.apiKeyCipher;
  if (updatedCiphers.appKeyCipher) _state.appKeyCipher = updatedCiphers.appKeyCipher;
  if (updatedCiphers.webhookSecretCipher !== undefined) {
    _state.webhookSecretCipher = updatedCiphers.webhookSecretCipher ?? null;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Webhook receiver (opt-in)
// ---------------------------------------------------------------------------

/**
 * handleWebhook — verify + parse + normalise + materialise an inbound Datadog
 * monitor-alert webhook event.
 *
 * Gateway substrate verifies HMAC-SHA256 before routing here when webhookIngress[]
 * is declared. This function provides secondary verification for tests / local dev.
 *
 * On accept: stores nothing (no monitor or event table).
 * Emits `extension.datadog.alert.received` audit event.
 */
export async function handleWebhook(
  payload: WebhookHandlePayload,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<WebhookHandleResult> {
  if (!_state) return { accepted: false, reason: "extension not installed" };
  if (!_state.monitorAlertWebhookEnabled || !_state.webhookSecretCipher) {
    return { accepted: false, reason: "monitor_alert_webhook_enabled is false" };
  }

  const sigHeader =
    payload.headers["x-datadog-signature"] ?? payload.headers["X-Datadog-Signature"];

  const { data: secretData } = await k9o.kibo.decrypt(
    _state.webhookSecretCipher.ciphertext,
    _state.webhookSecretCipher.keyId,
  );

  const verified = await verifyDatadogSignature(
    secretData.plaintext,
    sigHeader,
    payload.rawBody,
    payload.body,
  );

  if (!verified) {
    await k9o.audit.emit(AUDIT_EVENTS.WEBHOOK_SIGNATURE_INVALID, {
      site: _state.site,
      has_signature_header: !!sigHeader,
    });
    return { accepted: false, reason: "invalid X-Datadog-Signature or stale timestamp" };
  }

  await k9o.audit.emit(AUDIT_EVENTS.WEBHOOK_SIGNATURE_VALID, {
    site: _state.site,
  });

  const event = normaliseWebhook(payload.body);

  // The event is not stored: this extension keeps no monitor or event table.

  await k9o.audit.emit(AUDIT_EVENTS.ALERT_RECEIVED, {
    event_id: event.eventId,
    event_type: event.eventType,
    monitor_id: event.monitorId,
    site: _state.site,
  });

  return { accepted: true, event };
}

/**
 * processEvent — extract entity rows from a normalised Datadog event.
 * Pure helper for tests and local processing without a k9o client.
 */
export function processEvent(event: NormalisedEvent): {
  rawRow: NormalisedEvent;
  monitorRow: ReturnType<typeof extractMonitorRow>;
} {
  return {
    rawRow: event,
    monitorRow: extractMonitorRow(event),
  };
}

// ---------------------------------------------------------------------------
// Outbound API surface — delegate to outbound.ts with flag enforcement
// ---------------------------------------------------------------------------

/**
 * submitMetrics — push metric series to Datadog REST API v2 /api/v2/series.
 * Gated by `metric_submission_enabled` flag.
 */
export async function submitMetrics(
  series: MetricSeriesInput[],
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ accepted: boolean; intake_uuid: string }> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  const flags = getFlags();
  let result: { accepted: boolean; intake_uuid: string };
  try {
    result = await _submitMetrics(series, creds, k9o, flags);
  } catch (err) {
    await k9o.audit.emit(AUDIT_EVENTS.OUTBOUND_API_FAILED, {
      operation: "metrics.submit",
      error: err instanceof Error ? err.message : String(err),
      site: _state.site,
    });
    throw err;
  }

  if (flags.audit_metric_submission_enabled && series.length > 0) {
    await k9o.audit.emit(AUDIT_EVENTS.METRICS_SUBMITTED_AGGREGATE, {
      series_count: series.length,
      intake_uuid: result.intake_uuid,
      site: _state.site,
    });
  }

  return result;
}

/**
 * submitLogs — push structured logs to Datadog Log Management.
 * Gated by `log_submission_enabled` flag.
 */
export async function submitLogs(
  logs: LogEntry[],
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ accepted: boolean }> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  return _submitLogs(logs, creds, k9o, getFlags());
}

/**
 * submitEvent — post a Datadog event.
 * Gated by `event_submission_enabled` flag.
 */
export async function submitEvent(
  event: Parameters<typeof _submitEvent>[0],
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ accepted: boolean; event_id: number | null }> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  return _submitEvent(event, creds, k9o, getFlags());
}

/**
 * queryMetrics — execute a Datadog metrics query.
 * Gated by `query_passthrough_enabled` flag.
 */
export async function queryMetrics(
  query: string,
  from: number,
  to: number,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ series: Awaited<ReturnType<typeof _queryMetrics>>["series"] }> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  return _queryMetrics(query, from, to, creds, k9o, getFlags());
}

/**
 * searchLogs — search Datadog Log Management.
 * Gated by `query_passthrough_enabled` flag.
 */
export async function searchLogs(
  query: string,
  from: string,
  to: string,
  limit: number = 300,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ logs: Record<string, unknown>[]; status: string }> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  return _searchLogs(query, from, to, limit, creds, k9o, getFlags());
}

/**
 * searchEvents — query Datadog Events API.
 * Gated by `query_passthrough_enabled` flag.
 */
export async function searchEvents(
  query: string,
  start: number,
  end: number,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<{ events: Record<string, unknown>[] }> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  return _searchEvents(query, start, end, "normal", creds, k9o, getFlags());
}

/**
 * createMonitor — create a Datadog monitor.
 * Gated by `monitor_management_enabled` flag.
 */
export async function createMonitor(
  req: MonitorCreateRequest,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<MonitorMutationResult> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  const result = await _createMonitor(req, creds, k9o, getFlags());
  if (!result.mcPending) {
    await k9o.audit.emit(AUDIT_EVENTS.MONITOR_CREATED, {
      monitor_id: result.monitor_id,
      name: req.name,
      site: _state.site,
    });
  }
  return result;
}

/**
 * getMonitor — fetch live monitor state from Datadog.
 * Gated by `monitor_management_enabled` flag.
 */
export async function getMonitor(
  monitorId: string,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<Record<string, unknown>> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  return _getMonitor(monitorId, creds, k9o, getFlags());
}

/**
 * updateMonitor — update a Datadog monitor.
 * Gated by `monitor_management_enabled` flag.
 */
export async function updateMonitor(
  monitorId: string,
  req: MonitorUpdateRequest,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<MonitorMutationResult> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  const result = await _updateMonitor(monitorId, req, creds, k9o, getFlags());
  await k9o.audit.emit(AUDIT_EVENTS.MONITOR_UPDATED, {
    monitor_id: monitorId,
    site: _state.site,
  });
  return result;
}

/**
 * deleteMonitor — delete a Datadog monitor.
 * MC-gated for production monitors per `mc_production_monitor_delete_always_gated` flag.
 * Gated by `monitor_management_enabled` flag.
 */
export async function deleteMonitor(
  monitorId: string,
  monitorTags: string[],
  k9o: ExtensionClient = createExtensionClient(),
): Promise<MonitorMutationResult> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  let result: MonitorMutationResult;
  try {
    result = await _deleteMonitor(monitorId, monitorTags, creds, k9o, getFlags());
  } catch (err) {
    await k9o.audit.emit(AUDIT_EVENTS.OUTBOUND_API_FAILED, {
      operation: "monitor.delete",
      monitor_id: monitorId,
      error: err instanceof Error ? err.message : String(err),
      site: _state.site,
    });
    throw err;
  }
  if (result.mcPending) {
    await k9o.audit.emit(AUDIT_EVENTS.OUTBOUND_API_PROPOSED, {
      operation: "monitor.delete",
      monitor_id: monitorId,
      mc_job_id: result.mcJobId,
      site: _state.site,
    });
  } else if (result.mcRejected) {
    await k9o.audit.emit(AUDIT_EVENTS.OUTBOUND_API_REJECTED, {
      operation: "monitor.delete",
      monitor_id: monitorId,
      site: _state.site,
    });
  } else {
    await k9o.audit.emit(AUDIT_EVENTS.OUTBOUND_API_APPLIED, {
      operation: "monitor.delete",
      monitor_id: monitorId,
      site: _state.site,
    });
    await k9o.audit.emit(AUDIT_EVENTS.MONITOR_DELETED, {
      monitor_id: monitorId,
      site: _state.site,
    });
  }
  return result;
}

/**
 * muteMonitor — mute a Datadog monitor.
 * Gated by `monitor_management_enabled` flag.
 */
export async function muteMonitor(
  monitorId: string,
  endEpochSeconds: number | null = null,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<MonitorMutationResult> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  const result = await _muteMonitor(monitorId, endEpochSeconds, creds, k9o, getFlags());
  await k9o.audit.emit(AUDIT_EVENTS.MONITOR_MUTED, { monitor_id: monitorId, end_epoch_seconds: endEpochSeconds, site: _state.site });
  return result;
}

/**
 * unmuteMonitor — unmute a Datadog monitor.
 * Gated by `monitor_management_enabled` flag.
 */
export async function unmuteMonitor(
  monitorId: string,
  k9o: ExtensionClient = createExtensionClient(),
): Promise<MonitorMutationResult> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  const result = await _unmuteMonitor(monitorId, creds, k9o, getFlags());
  await k9o.audit.emit(AUDIT_EVENTS.MONITOR_UNMUTED, { monitor_id: monitorId, site: _state.site });
  return result;
}

// ---------------------------------------------------------------------------
// Sync tick (called from WASM background-logic scheduler)
// ---------------------------------------------------------------------------

/**
 * syncMonitors — execute one monitor-sync tick.
 * Called by the WASM background-logic scheduler per `monitor_sync_cadence_seconds`.
 */
export async function syncMonitors(
  k9o: ExtensionClient = createExtensionClient(),
): Promise<MonitorSyncResult> {
  if (!_state) throw new Error("k9o-datadog: install must be called first.");
  const creds = await loadCredentials(k9o);
  return _syncMonitors(creds, k9o, getFlags());
}
