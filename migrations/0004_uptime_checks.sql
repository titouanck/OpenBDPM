CREATE TABLE IF NOT EXISTS uptime_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checked_at TEXT NOT NULL,
  ok INTEGER NOT NULL,
  http_status INTEGER,
  api_state TEXT,
  latency_ms INTEGER NOT NULL,
  error_message TEXT
);

CREATE INDEX IF NOT EXISTS idx_uptime_checks_checked_at
  ON uptime_checks(checked_at);

CREATE TABLE IF NOT EXISTS uptime_alert_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  current_state TEXT NOT NULL DEFAULT 'ok',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  last_alert_sent_at TEXT,
  last_incident_started_at TEXT,
  last_error TEXT
);

INSERT OR IGNORE INTO uptime_alert_state (id, current_state, consecutive_failures)
VALUES (1, 'ok', 0);
