CREATE TABLE office_import_jobs (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    created_by uuid NOT NULL REFERENCES users (id),
    -- No foreign key on purpose: reaching a terminal state releases the source reservation
    -- and schedules blob.reclaim in the same transaction, and the reclaim must be free to
    -- delete the blob row afterwards.
    source_blob_id uuid NOT NULL,
    format text NOT NULL,
    target_space_id uuid,
    status text NOT NULL,
    result_asset_id uuid,
    error_code text,
    error_message text,
    error_status smallint,
    request_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    finished_at timestamptz,
    -- The running claim's expiry; also the claim token a stale worker must still match to settle.
    lease_expires_at timestamptz,
    -- The live claim's id (set exactly while running); a reclaimed job's stale worker cannot settle.
    claim_id uuid,
    -- The source blob while the job is queued/running, NULL once terminal. The composite FK
    -- (NO ACTION, like the other blob references) blocks blob deletion until termination,
    -- while an organization delete still cascades cleanly.
    active_source_blob_id uuid,
    CONSTRAINT ck_office_import_jobs_format
        CHECK (format IN ('docx', 'xlsx', 'csv', 'pptx')),
    CONSTRAINT ck_office_import_jobs_status
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
    -- One job per source blob per org: two jobs can never claim or double-release the same blob.
    CONSTRAINT uq_office_import_jobs_org_id_source_blob_id UNIQUE (org_id, source_blob_id),
    CONSTRAINT fk_office_import_jobs_active_source_blob
        FOREIGN KEY (org_id, active_source_blob_id) REFERENCES blobs (org_id, id) ON DELETE NO ACTION,
    CONSTRAINT ck_office_import_jobs_active_source_blob CHECK (
        (status IN ('queued', 'running') AND active_source_blob_id = source_blob_id)
        OR (status IN ('succeeded', 'failed', 'cancelled') AND active_source_blob_id IS NULL)
    ),
    CONSTRAINT ck_office_import_jobs_running_claim CHECK (
        (status = 'running' AND claim_id IS NOT NULL AND lease_expires_at IS NOT NULL)
        OR (status <> 'running' AND claim_id IS NULL AND lease_expires_at IS NULL)
    ),
    CONSTRAINT ck_office_import_jobs_failed_error CHECK (
        (status = 'failed' AND error_code IS NOT NULL AND error_message IS NOT NULL AND error_status IS NOT NULL)
        OR (status <> 'failed' AND error_code IS NULL AND error_message IS NULL AND error_status IS NULL)
    )
);

CREATE INDEX idx_office_import_jobs_org_id_created_at_id
    ON office_import_jobs (org_id, created_at DESC, id DESC);

CREATE INDEX idx_office_import_jobs_org_id_status
    ON office_import_jobs (org_id, status)
    WHERE status IN ('queued', 'running');

CREATE INDEX idx_office_import_jobs_org_id_lease_expires_at
    ON office_import_jobs (org_id, lease_expires_at)
    WHERE status = 'running';

CREATE INDEX idx_office_import_jobs_active_source_blob
    ON office_import_jobs (org_id, active_source_blob_id)
    WHERE active_source_blob_id IS NOT NULL;
