-- Comment threads on an object: a slide of a deck or one object of it, later a cell of a sheet.
-- A thread has a text anchor or an object anchor. Nothing writes an object anchor yet.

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
            LOCK TABLE doc_comment_threads IN ACCESS EXCLUSIVE MODE;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF clock_timestamp() >= give_up_at THEN
                RAISE EXCEPTION USING ERRCODE = 'lock_not_available',
                    MESSAGE = 'lock timeout: doc_comment_threads stayed busy, nothing was changed, run the migration again';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

-- NOT VALID keeps the table lock short: no row is read here. The next migration validates them.
-- A CHECK passes on NULL, so the kind is compared through COALESCE.
ALTER TABLE doc_comment_threads
    ADD COLUMN anchor_object jsonb NULL,
    ALTER COLUMN anchor_start DROP NOT NULL,
    ALTER COLUMN anchor_end DROP NOT NULL,
    ALTER COLUMN generation DROP NOT NULL,
    ALTER COLUMN quoted_text DROP NOT NULL,
    ADD CONSTRAINT ck_doc_comment_threads_anchor CHECK (
        (anchor_object IS NULL
            AND anchor_start IS NOT NULL AND anchor_end IS NOT NULL
            AND generation IS NOT NULL AND quoted_text IS NOT NULL)
        OR (anchor_object IS NOT NULL
            AND anchor_start IS NULL AND anchor_end IS NULL AND generation IS NULL)
    ) NOT VALID,
    ADD CONSTRAINT ck_doc_comment_threads_anchor_object CHECK (
        anchor_object IS NULL
        OR (jsonb_typeof(anchor_object) = 'object'
            AND COALESCE(anchor_object ->> 'kind', '') IN ('slide', 'cell')
            AND octet_length(anchor_object::text) <= 512)
    ) NOT VALID;
