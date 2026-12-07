/**
 * k9o-datadog — auth helpers.
 *
 * Datadog uses per-org API keys and per-user Application keys — no OAuth.
 * Both are sent as headers on every outbound request. The API key authorises
 * the request; the Application key identifies the user principal and controls
 * access to sensitive endpoints (dashboards, monitors, service accounts).
 *
 * Multi-site support — Datadog regional deployments have distinct base URLs:
 *   US1 (default) : https://api.datadoghq.com
 *   US3           : https://us3.datadoghq.com
 *   US5           : https://us5.datadoghq.com
 *   EU1           : https://api.datadoghq.eu
 *   AP1           : https://ap1.datadoghq.com
 *
 * Outbound headers:
 *   DD-API-KEY: <api_key>
 *   DD-APPLICATION-KEY: <app_key>
 *   Content-Type: application/json
 *   Accept: application/json
 */

export type DatadogSite = "us1" | "us3" | "us5" | "eu1" | "ap1";

export const DATADOG_SITES: Record<DatadogSite, string> = {
  us1: "https://api.datadoghq.com",
  us3: "https://us3.datadoghq.com",
  us5: "https://us5.datadoghq.com",
  eu1: "https://api.datadoghq.eu",
  ap1: "https://ap1.datadoghq.com",
};

export type Credentials = {
  /** Datadog API key — org-scoped; generated at Organization Settings → API Keys */
  api_key: string;
  /** Datadog Application key — user-scoped; generated at Organization Settings → Application Keys */
  app_key: string;
  /** Datadog site the org is on; determines the base URL for all outbound calls */
  site: DatadogSite;
  /**
   * Shared secret for signing inbound monitor-alert webhooks; configured per
   * webhook URL in Datadog. Optional — only required when
   * `monitor_alert_webhook_enabled` flag is true.
   */
  webhook_secret?: string;
};

/**
 * apiBaseUrl — resolve the Datadog REST API base URL for the given site.
 * Trailing slash NOT included.
 */
export function apiBaseUrl(site: DatadogSite): string {
  const url = DATADOG_SITES[site];
  if (!url) throw new Error(`Unknown Datadog site: ${site}`);
  return url;
}

/**
 * authHeaders — build the required headers for an outbound Datadog API call.
 */
export function authHeaders(apiKey: string, appKey: string): Record<string, string> {
  if (!apiKey) throw new Error("Datadog API key is empty.");
  if (!appKey) throw new Error("Datadog Application key is empty.");
  return {
    "DD-API-KEY": apiKey,
    "DD-APPLICATION-KEY": appKey,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

/**
 * validateCredentialShape — input validation prior to encrypting + persisting.
 * Throws descriptive Error on any required-field gap.
 *
 * webhook_secret is optional — required only when monitor_alert_webhook_enabled is true.
 */
export function validateCredentialShape(
  creds: Partial<Credentials>,
  options?: { requireWebhookSecret?: boolean },
): asserts creds is Credentials {
  if (!creds.api_key) throw new Error("Datadog api_key is required.");
  if (!creds.app_key) throw new Error("Datadog app_key is required.");
  if (!creds.site) throw new Error("Datadog site is required.");
  if (!DATADOG_SITES[creds.site]) {
    throw new Error(`Datadog site must be one of: ${Object.keys(DATADOG_SITES).join(", ")}. Got: ${creds.site}`);
  }
  if (options?.requireWebhookSecret && !creds.webhook_secret) {
    throw new Error("Datadog webhook_secret is required when monitor_alert_webhook_enabled is true.");
  }
}
