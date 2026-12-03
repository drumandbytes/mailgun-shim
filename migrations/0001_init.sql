-- One row per recipient send: maps Cloudflare's messageId back to the Mailgun-style batch id Ghost knows.
CREATE TABLE sends (
  cf_message_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  recipient TEXT NOT NULL,
  tags TEXT NOT NULL,
  user_vars TEXT NOT NULL,
  created REAL NOT NULL
);

-- Mailgun-shaped events served on GET /v3/{domain}/events. seq gives a stable paging order within one timestamp.
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  domain TEXT NOT NULL,
  ts REAL NOT NULL,
  type TEXT NOT NULL,
  recipient TEXT NOT NULL,
  message_id TEXT NOT NULL,
  tags TEXT NOT NULL,
  user_vars TEXT NOT NULL,
  extra TEXT NOT NULL
);

CREATE INDEX events_domain_ts ON events (domain, ts, seq);
