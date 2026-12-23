-- 005_run_jobs.sql
-- The durable job queue used to share the `runs` table with the run state store, so saving a RunRecord replaced the
-- queued JobRecord in the same row. Jobs now live in their own table (same columns, same run_id key).
CREATE TABLE IF NOT EXISTS run_jobs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  phase TEXT NOT NULL,
  mode TEXT NOT NULL,
  iteration INT NOT NULL DEFAULT 0,
  fence_token INT NOT NULL DEFAULT 1,
  lease_owner TEXT,
  lease_expires_at BIGINT,
  sandbox_handle_id TEXT,
  payload JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_jobs_session ON run_jobs (session_id);
CREATE INDEX IF NOT EXISTS idx_run_jobs_queue ON run_jobs (phase, updated_at);
CREATE INDEX IF NOT EXISTS idx_run_jobs_lease ON run_jobs (phase, lease_expires_at);
