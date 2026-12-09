-- Bytes stored in KV for each photo (full + thumb), and KV writes per UTC day.
ALTER TABLE photos ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0;

CREATE TABLE usage (
  day TEXT PRIMARY KEY,           -- YYYY-MM-DD, UTC (KV's daily limit resets at 00:00 UTC)
  kv_writes INTEGER NOT NULL DEFAULT 0
);
