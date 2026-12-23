-- What the import routes and the worker loop keep per job. The columns have constant defaults, so
-- the table is not rewritten, rows that exist get them, and a statement that names none of the new
-- columns works as before.
ALTER TABLE office_import_jobs
    -- The title of the new asset, settled when the job is queued. '' only on rows from before.
    ADD COLUMN title text NOT NULL DEFAULT '',
    -- What the file had and the import left out: [{"feature": "charts", "count": 3}].
    ADD COLUMN dropped jsonb NOT NULL DEFAULT '[]'::jsonb,
    -- How often the job was claimed, so a restart or a killed child is retried a bounded number of
    -- times.
    ADD COLUMN attempts smallint NOT NULL DEFAULT 0,
    ADD CONSTRAINT ck_office_import_jobs_title
        CHECK (char_length(title) <= 255 AND title !~ '[[:cntrl:]]'),
    ADD CONSTRAINT ck_office_import_jobs_dropped CHECK (jsonb_typeof(dropped) = 'array'),
    ADD CONSTRAINT ck_office_import_jobs_attempts CHECK (attempts >= 0);

-- A worker takes the oldest queued job over all organizations.
CREATE INDEX idx_office_import_jobs_queued_created_at_id
    ON office_import_jobs (created_at, id)
    WHERE status = 'queued';

-- It passes over a person who has a job running, and the cap on a person's waiting jobs counts
-- them. Both ask by person, whatever the organization.
CREATE INDEX idx_office_import_jobs_active_created_by_status
    ON office_import_jobs (created_by, status)
    WHERE status IN ('queued', 'running');

-- Recovery reads idx_office_import_jobs_org_id_lease_expires_at, which holds running rows only, and
-- the pruning of upload reservations reads idx_office_import_jobs_active_source_blob.
