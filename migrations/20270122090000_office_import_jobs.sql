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
    CONSTRAINT ck_office_import_jobs_format
        CHECK (format IN ('docx', 'xlsx', 'csv', 'pptx')),
    CONSTRAINT ck_office_import_jobs_status
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
    -- One job per source blob per org: two jobs can never claim or double-release the same blob.
    CONSTRAINT uq_office_import_jobs_org_id_source_blob_id UNIQUE (org_id, source_blob_id),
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
