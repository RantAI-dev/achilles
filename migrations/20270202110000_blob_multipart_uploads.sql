-- The S3 multipart upload behind a blob, and the parts the client has finished
-- (docs/ARCHITECTURE.md §4.3). Nothing writes these tables yet.

-- The foreign keys lock organizations, users and blobs. Requests read and write them in several
-- orders, so this never waits for one while holding another: each try waits 200 ms for blobs only,
-- takes the other two with NOWAIT, and gives everything back when one is busy. After about 5 s it
-- stops with a lock timeout: nothing is changed, so run `achilles-server migrate` again once the
-- blocking transaction finishes. SET LOCAL ends with the migration.
SET LOCAL lock_timeout = '200ms';

DO $$
DECLARE
    give_up_at timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
    LOOP
        -- A block with an EXCEPTION clause is a subtransaction: its rollback releases its locks.
        BEGIN
            LOCK TABLE blobs IN SHARE ROW EXCLUSIVE MODE;
            LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF clock_timestamp() >= give_up_at THEN
                RAISE EXCEPTION USING ERRCODE = 'lock_not_available',
                    MESSAGE = 'lock timeout: blobs, organizations or users stayed busy, nothing was changed, run the migration again';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

CREATE TABLE blob_multipart_uploads (
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    blob_id uuid NOT NULL,
    created_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    storage_key text NOT NULL,
    upload_id text NOT NULL,
    part_size_bytes bigint NOT NULL,
    expected_parts int NOT NULL,
    state text NOT NULL,
    expires_at timestamptz NOT NULL,
    completed_at timestamptz NULL,
    verify_attempts int NOT NULL DEFAULT 0,
    next_verify_at timestamptz NULL,
    verify_lease_until timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_blob_multipart_uploads PRIMARY KEY (org_id, blob_id),
    CONSTRAINT fk_blob_multipart_uploads_blob FOREIGN KEY (org_id, blob_id)
        REFERENCES blobs (org_id, id) ON DELETE CASCADE,
    CONSTRAINT uq_blob_multipart_uploads_storage_key UNIQUE (storage_key),
    -- The S3 client refuses any other id, so its key would stay in the clean-up queue for ever.
    CONSTRAINT ck_blob_multipart_uploads_upload_id
        CHECK (octet_length(upload_id) BETWEEN 1 AND 2048),
    CONSTRAINT ck_blob_multipart_uploads_part_size_bytes CHECK (part_size_bytes > 0),
    CONSTRAINT ck_blob_multipart_uploads_expected_parts
        CHECK (expected_parts BETWEEN 1 AND 10000),
    CONSTRAINT ck_blob_multipart_uploads_state
        CHECK (state IN ('open', 'completing', 'verifying', 'ready', 'failed', 'aborted')),
    -- Without a time the verifier never takes the row, and its reservation would stay for ever.
    CONSTRAINT ck_blob_multipart_uploads_next_verify_at
        CHECK (state NOT IN ('completing', 'verifying') OR next_verify_at IS NOT NULL)
);

-- The verifier takes the oldest due upload and the expiry pass the oldest open one. No index on
-- upload_id: Cloudflare R2 lists an upload under another id each time, so nothing looks one up by it.
CREATE INDEX idx_blob_multipart_uploads_next_verify_at
    ON blob_multipart_uploads (next_verify_at) WHERE state IN ('completing', 'verifying');
CREATE INDEX idx_blob_multipart_uploads_expires_at
    ON blob_multipart_uploads (expires_at) WHERE state = 'open';
CREATE INDEX idx_blob_multipart_uploads_org_id_created_by
    ON blob_multipart_uploads (org_id, created_by) WHERE state = 'open';
CREATE INDEX idx_blob_multipart_uploads_updated_at
    ON blob_multipart_uploads (updated_at) WHERE state IN ('failed', 'aborted');

CREATE TABLE blob_multipart_parts (
    org_id uuid NOT NULL,
    blob_id uuid NOT NULL,
    part_number int NOT NULL,
    etag text NOT NULL,
    size_bytes bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_blob_multipart_parts PRIMARY KEY (org_id, blob_id, part_number),
    CONSTRAINT fk_blob_multipart_parts_upload FOREIGN KEY (org_id, blob_id)
        REFERENCES blob_multipart_uploads (org_id, blob_id) ON DELETE CASCADE,
    CONSTRAINT ck_blob_multipart_parts_part_number CHECK (part_number BETWEEN 1 AND 10000),
    CONSTRAINT ck_blob_multipart_parts_size_bytes CHECK (size_bytes > 0),
    CONSTRAINT ck_blob_multipart_parts_etag CHECK (etag ~ '^[0-9a-fA-F"-]{1,128}$')
);

-- The expiry of single uploads deletes their blobs, and with one its upload row by cascade, so a
-- running upload must never hang on a single blob. A foreign key could say so only with a new unique
-- index on blobs, built under a lock. Nothing changes the kind of a blob after its insert.
CREATE FUNCTION blob_multipart_uploads_check_kind() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM blobs
        WHERE org_id = NEW.org_id AND id = NEW.blob_id AND upload_kind <> 'multipart'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'check_violation',
            CONSTRAINT = 'ck_blob_multipart_uploads_kind',
            MESSAGE = 'ck_blob_multipart_uploads_kind: the blob is not a multipart upload';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_blob_multipart_uploads_check_kind
    BEFORE INSERT ON blob_multipart_uploads
    FOR EACH ROW
    EXECUTE FUNCTION blob_multipart_uploads_check_kind();

-- A row can go by cascade, with its organization or its blob, while S3 still holds the upload.
-- A failed upload is left out: its key was queued when it failed, and the drain may be done with it.
-- An open upload waits 16 minutes, because part links live 15 and SeaweedFS accepts a part after
-- an abort. The others wait an hour, because an S3 Complete may still be running and would make the
-- object after the clean-up. A key already queued keeps a known upload id and the later time, as
-- enqueue_orphan_key does.
CREATE FUNCTION blob_multipart_uploads_queue_orphan_key() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO blob_orphan_keys (storage_key, upload_id, next_attempt_at)
    VALUES (
        OLD.storage_key,
        OLD.upload_id,
        now() + CASE WHEN OLD.state = 'open' THEN interval '16 minutes' ELSE interval '1 hour' END
    )
    ON CONFLICT (storage_key) DO UPDATE SET
        upload_id = COALESCE(EXCLUDED.upload_id, blob_orphan_keys.upload_id),
        next_attempt_at = GREATEST(blob_orphan_keys.next_attempt_at, EXCLUDED.next_attempt_at),
        updated_at = now();
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_blob_multipart_uploads_queue_orphan_key
    AFTER DELETE ON blob_multipart_uploads
    FOR EACH ROW
    WHEN (OLD.state IN ('open', 'completing', 'verifying'))
    EXECUTE FUNCTION blob_multipart_uploads_queue_orphan_key();
