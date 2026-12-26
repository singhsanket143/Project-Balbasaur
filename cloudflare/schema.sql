CREATE TABLE IF NOT EXISTS jobs (
  key TEXT PRIMARY KEY,           -- event|email|product: one welcome per purchase
  enrollment TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | sending | sent | dead
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (status, next_at);
