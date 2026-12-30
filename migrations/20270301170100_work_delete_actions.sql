-- Forward-only delete actions for Work references to Workspace assets and teams.
-- Keeps org_id intact on SET NULL via PostgreSQL column lists so tenant scope is never cleared.

SET LOCAL lock_timeout = '5s';

-- Take table locks in the server's lock order: teams before workspace_assets.
LOCK TABLE teams, workspace_assets IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
    constraint_name text;
BEGIN
    -- 1. work_context_documents (org_id, asset_id) -> workspace_assets ON DELETE CASCADE
    FOR constraint_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.confrelid
        WHERE c.conrelid = 'work_context_documents'::regclass
          AND c.contype = 'f'
          AND r.relname = 'workspace_assets'
    LOOP
        EXECUTE format('ALTER TABLE work_context_documents DROP CONSTRAINT %I', constraint_name);
    END LOOP;

    -- 2. task_projects (org_id, owner_team_id) -> teams ON DELETE SET NULL (owner_team_id)
    FOR constraint_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.confrelid
        WHERE c.conrelid = 'task_projects'::regclass
          AND c.contype = 'f'
          AND r.relname = 'teams'
    LOOP
        EXECUTE format('ALTER TABLE task_projects DROP CONSTRAINT %I', constraint_name);
    END LOOP;

    -- 3. tasks (org_id, team_id) -> teams ON DELETE SET NULL (team_id)
    FOR constraint_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.confrelid
        WHERE c.conrelid = 'tasks'::regclass
          AND c.contype = 'f'
          AND r.relname = 'teams'
    LOOP
        EXECUTE format('ALTER TABLE tasks DROP CONSTRAINT %I', constraint_name);
    END LOOP;

    -- 4. work_team_links (org_id, team_id) -> teams ON DELETE CASCADE
    FOR constraint_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.confrelid
        WHERE c.conrelid = 'work_team_links'::regclass
          AND c.contype = 'f'
          AND r.relname = 'teams'
    LOOP
        EXECUTE format('ALTER TABLE work_team_links DROP CONSTRAINT %I', constraint_name);
    END LOOP;

    -- 5. work_roster_history (org_id, link_id) -> work_team_links ON DELETE CASCADE
    FOR constraint_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.confrelid
        WHERE c.conrelid = 'work_roster_history'::regclass
          AND c.contype = 'f'
          AND r.relname = 'work_team_links'
    LOOP
        EXECUTE format('ALTER TABLE work_roster_history DROP CONSTRAINT %I', constraint_name);
    END LOOP;

    -- 6. work_requests (org_id, destination_team_id) -> teams ON DELETE SET NULL (destination_team_id)
    FOR constraint_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.confrelid
        WHERE c.conrelid = 'work_requests'::regclass
          AND c.contype = 'f'
          AND r.relname = 'teams'
    LOOP
        EXECUTE format('ALTER TABLE work_requests DROP CONSTRAINT %I', constraint_name);
    END LOOP;

    -- 7. work_request_steps (org_id, team_id) -> teams ON DELETE SET NULL (team_id)
    FOR constraint_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.confrelid
        WHERE c.conrelid = 'work_request_steps'::regclass
          AND c.contype = 'f'
          AND r.relname = 'teams'
    LOOP
        EXECUTE format('ALTER TABLE work_request_steps DROP CONSTRAINT %I', constraint_name);
    END LOOP;
END $$;

ALTER TABLE work_context_documents
    ADD CONSTRAINT fk_work_context_documents_asset
    FOREIGN KEY (org_id, asset_id)
    REFERENCES workspace_assets (org_id, id)
    ON DELETE CASCADE;

ALTER TABLE task_projects
    ADD CONSTRAINT fk_task_projects_owner_team
    FOREIGN KEY (org_id, owner_team_id)
    REFERENCES teams (org_id, id)
    ON DELETE SET NULL (owner_team_id);

ALTER TABLE tasks
    ADD CONSTRAINT fk_tasks_team
    FOREIGN KEY (org_id, team_id)
    REFERENCES teams (org_id, id)
    ON DELETE SET NULL (team_id);

ALTER TABLE work_team_links
    ADD CONSTRAINT fk_work_team_links_team
    FOREIGN KEY (org_id, team_id)
    REFERENCES teams (org_id, id)
    ON DELETE CASCADE;

ALTER TABLE work_roster_history
    ADD CONSTRAINT fk_work_roster_history_link
    FOREIGN KEY (org_id, link_id)
    REFERENCES work_team_links (org_id, id)
    ON DELETE CASCADE;

ALTER TABLE work_requests
    ADD CONSTRAINT fk_work_requests_destination_team
    FOREIGN KEY (org_id, destination_team_id)
    REFERENCES teams (org_id, id)
    ON DELETE SET NULL (destination_team_id);

ALTER TABLE work_request_steps
    ADD CONSTRAINT fk_work_request_steps_team
    FOREIGN KEY (org_id, team_id)
    REFERENCES teams (org_id, id)
    ON DELETE SET NULL (team_id);

-- Track rows whose team was cleared by team deletion so "no team, any team lead"
-- access rules do not expose detached rows to unrelated team leads.
ALTER TABLE tasks
    ADD COLUMN IF NOT EXISTS team_detached boolean NOT NULL DEFAULT false;

ALTER TABLE work_requests
    ADD COLUMN IF NOT EXISTS team_detached boolean NOT NULL DEFAULT false;
