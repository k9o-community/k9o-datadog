-- k9o-datadog: initial schema, one table. It holds the connection and monitor-sync state of one Datadog site.
CREATE TABLE datadog_sync_state (
  site                  TEXT PRIMARY KEY,
  installed_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_event_id         TEXT,
  last_event_at         TIMESTAMPTZ,
  last_health_check     TIMESTAMPTZ,
  last_monitor_sync_at  TIMESTAMPTZ,
  lag_monitors          INTEGER NOT NULL DEFAULT 0,
  last_error            TEXT,
  monitor_count         INTEGER NOT NULL DEFAULT 0
);
