-- Atomic media budget table for Cloudflare D1 (adapted from JoshBox media-budget)
CREATE TABLE IF NOT EXISTS song_studio_media_budget (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1,
  reserved_bytes INTEGER NOT NULL DEFAULT 0,
  reserved_puts INTEGER NOT NULL DEFAULT 0,
  reserved_reads INTEGER NOT NULL DEFAULT 0,
  reserved_daily_ops INTEGER NOT NULL DEFAULT 0,
  reserved_day TEXT NOT NULL DEFAULT (date('now')),
  write_key TEXT,
  max_bytes INTEGER NOT NULL DEFAULT 21474836480, -- 20 GiB cap
  max_puts INTEGER NOT NULL DEFAULT 50000,
  max_reads INTEGER NOT NULL DEFAULT 500000,
  max_daily_ops INTEGER NOT NULL DEFAULT 10000
);

INSERT OR IGNORE INTO song_studio_media_budget (id, enabled) VALUES (1, 1);
