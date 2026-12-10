ALTER TABLE site_daily_stats
  ADD COLUMN github_downloads INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS github_release_asset_state (
  asset_id INTEGER PRIMARY KEY,
  tag_name TEXT NOT NULL,
  published_at TEXT,
  asset_name TEXT NOT NULL,
  asset_kind TEXT NOT NULL CHECK (asset_kind IN ('installer', 'portable')),
  download_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_github_release_asset_tag
  ON github_release_asset_state(tag_name);

CREATE TABLE IF NOT EXISTS github_download_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at INTEGER NOT NULL,
  asset_id INTEGER NOT NULL,
  tag_name TEXT NOT NULL,
  asset_kind TEXT NOT NULL CHECK (asset_kind IN ('installer', 'portable')),
  delta INTEGER NOT NULL DEFAULT 0,
  cumulative INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_github_download_snapshots_captured
  ON github_download_snapshots(captured_at);
