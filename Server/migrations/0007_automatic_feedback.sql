ALTER TABLE source_blocks ADD COLUMN kind TEXT NOT NULL DEFAULT 'manual' CHECK(kind IN ('manual','auto'));
ALTER TABLE source_blocks ADD COLUMN lyrics_hash TEXT;
ALTER TABLE source_blocks ADD COLUMN expires_at TEXT;
ALTER TABLE source_block_history ADD COLUMN kind TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE source_block_history ADD COLUMN lyrics_hash TEXT;
ALTER TABLE source_block_history ADD COLUMN protected_until TEXT;
CREATE INDEX block_protections ON source_block_history(block_id,lyrics_hash,protected_until);
CREATE INDEX block_history_report ON source_block_history(report_id);
CREATE INDEX block_report ON source_blocks(report_id);

ALTER TABLE lyric_reports ADD COLUMN action TEXT NOT NULL DEFAULT 'recorded';
ALTER TABLE lyric_reports ADD COLUMN auto_block_id TEXT;
ALTER TABLE lyric_reports ADD COLUMN group_key TEXT;
CREATE INDEX report_group ON lyric_reports(group_key,created_at DESC,id DESC);

-- Each row represents one actual automatic activation, even after an undo.
CREATE TABLE auto_block_events (
  report_id TEXT PRIMARY KEY REFERENCES lyric_reports(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  spotify_id TEXT NOT NULL,
  token_key TEXT NOT NULL,
  network_key TEXT NOT NULL
);
CREATE INDEX auto_events_time ON auto_block_events(created_at);
CREATE INDEX auto_events_track ON auto_block_events(spotify_id,created_at);
CREATE INDEX auto_events_token ON auto_block_events(token_key,created_at);
CREATE INDEX auto_events_network ON auto_block_events(network_key,created_at);
