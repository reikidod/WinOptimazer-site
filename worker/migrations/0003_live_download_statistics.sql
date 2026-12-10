ALTER TABLE site_daily_stats
  ADD COLUMN downloads INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS site_active_sessions (
  session_hash TEXT PRIMARY KEY,
  last_seen INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_site_active_sessions_last_seen
  ON site_active_sessions(last_seen);

CREATE TABLE IF NOT EXISTS site_download_events (
  event_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  asset TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_site_download_events_created_at
  ON site_download_events(created_at);

CREATE TRIGGER IF NOT EXISTS trg_site_download_event_count
AFTER INSERT ON site_download_events
BEGIN
  INSERT INTO site_daily_stats (day, views, sessions, downloads)
  VALUES (NEW.day, 0, 0, 1)
  ON CONFLICT(day) DO UPDATE SET downloads = site_daily_stats.downloads + 1;
END;
