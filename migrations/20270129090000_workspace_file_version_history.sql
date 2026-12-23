-- Drive file version history: columns, constraints, and the trigger that keeps superseded_at
-- for every writer of workspace_assets.current_file_version_id.

-- Lock both tables up front, and wait only while holding neither. A request of the running release
-- may read the two in either order (the daily storage recount reads the versions first), so waiting
-- for one table while holding the other ends in a deadlock that PostgreSQL breaks by failing one
-- side. So each try waits for the first table only, takes the second with NOWAIT, and gives the
-- first back when the second is busy. The short wait keeps requests from queueing up behind it.
-- After about 5 s it stops with a lock timeout: the migration transaction rolls back, nothing is
-- changed and no row is written to _sqlx_migrations, so run `achilles-server migrate` again once
-- the blocking transaction finishes. SET LOCAL ends with the migration.
SET LOCAL lock_timeout = '200ms';

DO $$
DECLARE
    give_up_at timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
    LOOP
        -- A block with an EXCEPTION clause is a subtransaction: its rollback releases its locks.
        BEGIN
            LOCK TABLE workspace_assets IN ACCESS EXCLUSIVE MODE;
            LOCK TABLE workspace_file_versions IN ACCESS EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF clock_timestamp() >= give_up_at THEN
                RAISE EXCEPTION USING ERRCODE = 'lock_not_available',
                    MESSAGE = 'lock timeout: workspace_assets or workspace_file_versions stayed busy, nothing was changed, run the migration again';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

ALTER TABLE workspace_file_versions
    ADD COLUMN superseded_at timestamptz NULL,
    ADD COLUMN unpinned_at timestamptz NULL,
    -- No foreign key: the uploaded blob may be reclaimed once its bytes are shared with an older blob.
    ADD COLUMN uploaded_blob_id uuid NULL,
    ADD COLUMN filename text NULL,
    ADD COLUMN restored_from_version int NULL,
    ADD CONSTRAINT ck_workspace_file_versions_filename
        CHECK (filename IS NULL OR char_length(filename) BETWEEN 1 AND 255),
    ADD CONSTRAINT ck_workspace_file_versions_restored_from_version
        CHECK (restored_from_version IS NULL OR restored_from_version > 0);

-- The current version pointer moved: mark the version it left as superseded and clear
-- superseded_at on the one it now points at. A trigger covers every writer of the pointer,
-- including an older server release during a rolling deploy.
CREATE FUNCTION workspace_assets_supersede_file_version() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF OLD.current_file_version_id IS NOT NULL THEN
        UPDATE workspace_file_versions
        SET superseded_at = now(), updated_at = now()
        WHERE org_id = OLD.org_id AND asset_id = OLD.id AND id = OLD.current_file_version_id;
    END IF;
    IF NEW.current_file_version_id IS NOT NULL THEN
        UPDATE workspace_file_versions
        SET superseded_at = NULL, updated_at = now()
        WHERE org_id = NEW.org_id AND asset_id = NEW.id AND id = NEW.current_file_version_id
            AND superseded_at IS NOT NULL;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_workspace_assets_supersede_file_version
    AFTER UPDATE OF current_file_version_id ON workspace_assets
    FOR EACH ROW
    WHEN (OLD.current_file_version_id IS DISTINCT FROM NEW.current_file_version_id)
    EXECUTE FUNCTION workspace_assets_supersede_file_version();

-- Existing versions that are not current start their retention clock now.
UPDATE workspace_file_versions v
SET superseded_at = now(), updated_at = now()
WHERE NOT EXISTS (
    SELECT 1 FROM workspace_assets a
    WHERE a.org_id = v.org_id AND a.id = v.asset_id AND a.current_file_version_id = v.id
);
