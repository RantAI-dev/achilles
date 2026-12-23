-- Blobs uploaded in parts: the kind of upload, the states of one that is being checked or has
-- failed, and no digest until it is ready. Nothing writes the new states or a null sha256 yet.

-- Lock the table in short tries, so requests do not queue up behind one long wait. Each try waits
-- 200 ms. After about 5 s it stops with a lock timeout: the migration transaction rolls back,
-- nothing is changed and no row is written to _sqlx_migrations, so run `achilles-server migrate`
-- again once the blocking transaction finishes. SET LOCAL ends with the migration.
SET LOCAL lock_timeout = '200ms';

DO $$
DECLARE
    give_up_at timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
    LOOP
        -- A block with an EXCEPTION clause is a subtransaction: its rollback releases its locks.
        BEGIN
            LOCK TABLE blobs IN ACCESS EXCLUSIVE MODE;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF clock_timestamp() >= give_up_at THEN
                RAISE EXCEPTION USING ERRCODE = 'lock_not_available',
                    MESSAGE = 'lock timeout: blobs stayed busy, nothing was changed, run the migration again';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

-- NOT VALID keeps the table lock short: no row is read here. The next migration validates them.
ALTER TABLE blobs
    ADD COLUMN upload_kind text NOT NULL DEFAULT 'single',
    ALTER COLUMN sha256 DROP NOT NULL,
    DROP CONSTRAINT ck_blobs_status,
    ADD CONSTRAINT ck_blobs_status
        CHECK (status IN ('pending', 'verifying', 'ready', 'failed')) NOT VALID,
    ADD CONSTRAINT ck_blobs_upload_kind
        CHECK (upload_kind IN ('single', 'multipart')) NOT VALID,
    ADD CONSTRAINT ck_blobs_multipart_status
        CHECK (status NOT IN ('verifying', 'failed') OR upload_kind = 'multipart') NOT VALID,
    ADD CONSTRAINT ck_blobs_sha256_present
        CHECK (sha256 IS NOT NULL OR (upload_kind = 'multipart' AND status <> 'ready')) NOT VALID;
