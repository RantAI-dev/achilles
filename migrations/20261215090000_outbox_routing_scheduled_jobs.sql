-- W3-0a: how the dispatcher routes an outbox row, and org-scoped scheduled jobs.

-- aggregate: the handler registered for aggregate_type picks the recipients (chat: "conversation").
-- targeted: the stored payload goes to target_org_id/target_user_id only, with no handler.
-- consumer_only: no socket delivery; only outbox consumers (notifications, search) read the row.
-- The constant default adds the column without a rewrite. NOT VALID skips scanning the existing
-- rows under this lock (all of them are 'aggregate', so they pass); every new or updated row is checked.
ALTER TABLE outbox_events
    ADD COLUMN delivery_mode text NOT NULL DEFAULT 'aggregate',
    ADD CONSTRAINT ck_outbox_events_delivery_mode
        CHECK (delivery_mode IN ('aggregate', 'targeted', 'consumer_only')) NOT VALID,
    ADD CONSTRAINT ck_outbox_events_targeted_has_target
        CHECK (delivery_mode <> 'targeted' OR target_user_id IS NOT NULL) NOT VALID;

-- One row per job. The sweeper claims a due pending row with FOR UPDATE SKIP LOCKED, sets it
-- completed and runs its handler in the same transaction, so the handler's writes and the completion
-- commit together. A row that is not committed (crash, restart) is pending again.
CREATE TABLE scheduled_jobs (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    kind text NOT NULL,
    dedupe_key text NULL,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'pending',
    run_at timestamptz NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    last_error text NULL,
    completed_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_scheduled_jobs_kind CHECK (kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
    CONSTRAINT ck_scheduled_jobs_dedupe_key
        CHECK (dedupe_key IS NULL OR char_length(dedupe_key) BETWEEN 1 AND 200),
    CONSTRAINT ck_scheduled_jobs_status
        CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
    CONSTRAINT ck_scheduled_jobs_attempts CHECK (attempts >= 0),
    CONSTRAINT ck_scheduled_jobs_completed_at CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);

CREATE INDEX idx_scheduled_jobs_pending_run_at_id ON scheduled_jobs (run_at, id)
    WHERE status = 'pending';
CREATE INDEX idx_scheduled_jobs_org_id_pending_run_at ON scheduled_jobs (org_id, run_at, id)
    WHERE status = 'pending';
CREATE INDEX idx_scheduled_jobs_finished_updated_at ON scheduled_jobs (updated_at)
    WHERE status IN ('completed', 'cancelled');
-- One pending job per key, so a reschedule replaces the pending row instead of adding one.
CREATE UNIQUE INDEX uq_scheduled_jobs_org_id_kind_dedupe_key ON scheduled_jobs (org_id, kind, dedupe_key)
    WHERE status = 'pending' AND dedupe_key IS NOT NULL;
