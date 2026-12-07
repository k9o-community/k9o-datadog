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
