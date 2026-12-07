/**
 * k9o-datadog — webhook receiver helpers.
 *
 * Datadog signs outbound webhook POST bodies with HMAC-SHA256 using the
 * per-endpoint shared secret configured in the Webhook Integration. The
 * signature is delivered in the `X-Datadog-Signature` header as a hex digest.
 *
 * Replay protection: Datadog webhook payloads include a `last_updated` field
 * (Unix epoch milliseconds). We reject events where `last_updated` is outside
 * a configurable tolerance window (default 5 minutes) of the current clock.
 *
 * Event type is read from the `event_type` field of the parsed body. Datadog
 * wraps monitor-related webhooks in a body whose `alert_type` / `event_type`
 * fields describe the trigger. We normalise all known types to a typed union.
 *
 * Delivery deduplication: the webhook payload carries a unique `id` field
 * (Datadog event ID, integer). Extension callers should treat `eventId` as
 * the idempotency key when upserting into the `datadog_events` ledger.
 */

const DEFAULT_TOLERANCE_MS = 300_000; // 5 minutes

export type DatadogEventType =
  | "monitor.alert"
  | "monitor.recovery"
  | "monitor.no_data"
  | "monitor.renotify"
  | "event.trigger"
  | "unknown";

export type NormalisedEvent = {
  eventType: DatadogEventType;
  /** Datadog event/monitor ID — used as the idempotency deduplication key */
  eventId: string;
  /** Monitor ID (present on monitor.* events; empty string for event.trigger) */
  monitorId: string;
  /** Monitor name / alert title */
  title: string;
  /** Alert status string from Datadog (e.g. "Alert", "Recovered", "No Data") */
  alertStatus: string;
  /** The host that triggered the event (may be empty for aggregate monitors) */
  hostname: string;
  /** Space-separated tag string from Datadog (e.g. "env:production,service:api") */
  tags: string;
  /** Unix epoch milliseconds from the `last_updated` field */
  lastUpdatedMs: number;
  /** Raw event payload — preserved verbatim for the event ledger */
  payload: Record<string, unknown>;
  receivedAtMs: number;
};

const KNOWN_EVENT_TYPES = new Set<string>([
  "monitor.alert",
  "monitor.recovery",
  "monitor.no_data",
  "monitor.renotify",
  "event.trigger",
]);

/**
 * verifyDatadogSignature — verify the `X-Datadog-Signature` header against
 * the raw request body using HMAC-SHA256(webhookSecret, rawBody).
 *
 * Returns `true` only when (1) signature matches and (2) the `last_updated`
 * timestamp in the parsed body is within the replay tolerance window.
 *
 * `nowMs` is injectable for deterministic testing; defaults to `Date.now()`.
 */
export async function verifyDatadogSignature(
  webhookSecret: string,
  signatureHeader: string | undefined,
  rawBody: string,
  parsedBody: Record<string, unknown>,
  options?: { toleranceMs?: number; nowMs?: number },
): Promise<boolean> {
  if (!webhookSecret || !signatureHeader || !rawBody) return false;

  const expectedHex = await hmacSha256Hex(webhookSecret, rawBody);
  if (!constantTimeHexEquals(expectedHex, signatureHeader.trim())) return false;

  // Replay check via last_updated (Unix ms from Datadog)
  const lastUpdated = Number(parsedBody["last_updated"] ?? parsedBody["date_happened"] ?? 0);
  if (!lastUpdated) return false;

  const toleranceMs = options?.toleranceMs ?? DEFAULT_TOLERANCE_MS;
  const nowMs = options?.nowMs ?? Date.now();
  const ageMs = Math.abs(nowMs - lastUpdated);
  return ageMs <= toleranceMs;
}

async function hmacSha256Hex(secret: string, data: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * normaliseWebhook — convert a verified webhook body into a NormalisedEvent.
 *
 * Caller verifies the signature first, then passes the parsed JSON body here.
 * Returns a row ready for insert into `datadog_events`.
 */
export function normaliseWebhook(body: Record<string, unknown>): NormalisedEvent {
  const rawType = String(body["event_type"] ?? body["alert_type"] ?? "");
  const eventType: DatadogEventType = (KNOWN_EVENT_TYPES.has(rawType) ? rawType : "unknown") as DatadogEventType;

  const eventId = String(body["id"] ?? "");
  const monitorId = String(body["monitor_id"] ?? "");
  const title = String(body["title"] ?? body["event_title"] ?? "");
  const alertStatus = String(body["alert_status"] ?? body["alert_type"] ?? "");
  const hostname = String(body["hostname"] ?? body["host"] ?? "");
  const tags = String(body["tags"] ?? "");
  const lastUpdatedMs = Number(body["last_updated"] ?? body["date_happened"] ?? 0);

  return {
    eventType,
    eventId,
    monitorId,
    title,
    alertStatus,
    hostname,
    tags,
    lastUpdatedMs,
    payload: body,
    receivedAtMs: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Entity extractors
// ---------------------------------------------------------------------------

export type MonitorRow = {
  monitorId: string;
  title: string;
  alertStatus: string;
  hostname: string;
  tags: string;
  lastUpdatedMs: number;
  lastEventAtMs: number;
};

/**
 * extractMonitorRow — pull a `datadog_monitors` row shape from a normalised
 * event. Returns null for non-monitor events (event.trigger / unknown).
 */
export function extractMonitorRow(event: NormalisedEvent): MonitorRow | null {
  if (!event.eventType.startsWith("monitor.")) return null;
  return {
    monitorId: event.monitorId,
    title: event.title,
    alertStatus: event.alertStatus,
    hostname: event.hostname,
    tags: event.tags,
    lastUpdatedMs: event.lastUpdatedMs,
    lastEventAtMs: event.receivedAtMs,
  };
}
