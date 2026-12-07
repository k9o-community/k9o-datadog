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
