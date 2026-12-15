-- Workspace Spaces, assets, stars and direct grants (W4-2a).

CREATE TABLE workspace_org_settings (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    space_creation_policy text NOT NULL DEFAULT 'admins_and_leads',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_workspace_org_settings_org_id UNIQUE (org_id),
    CONSTRAINT ck_workspace_org_settings_policy
        CHECK (space_creation_policy IN ('admins_only', 'admins_and_leads', 'all_members'))
);
-- No row means the defaults, like org_calendar_settings.

CREATE TABLE workspace_spaces (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    visibility text NOT NULL,
    default_access text NOT NULL,
    team_id uuid NULL,
    -- True while some team's default_space_id points here. Set by the team provisioner, cleared by
    -- detach_team_space. No CHECK ties it to team_id: during DELETE FROM organizations the teams FK
    -- may set team_id NULL before this row goes, and such a CHECK would fail the cascade.
    is_team_default boolean NOT NULL DEFAULT false,
    icon text NOT NULL,
    created_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_workspace_spaces_org_id_id UNIQUE (org_id, id),
    CONSTRAINT ck_workspace_spaces_name CHECK (char_length(name) BETWEEN 1 AND 120),
    CONSTRAINT ck_workspace_spaces_description CHECK (char_length(description) <= 1000),
    CONSTRAINT ck_workspace_spaces_visibility CHECK (visibility IN ('company', 'team', 'private')),
    CONSTRAINT ck_workspace_spaces_default_access CHECK (default_access IN ('view', 'edit')),
    CONSTRAINT ck_workspace_spaces_icon
        CHECK (icon IN ('book', 'layers', 'briefcase', 'megaphone', 'users', 'lock')),
    -- Only a team Space names a team. A team Space whose team was deleted keeps visibility 'team'
    -- with team_id NULL; org admins and explicit managers still reach it. The service, not the
    -- table, requires a team on create and on a PATCH that sets visibility or teamId, because this
    -- FK sets team_id NULL on team delete.
    CONSTRAINT ck_workspace_spaces_team_only_for_team CHECK (team_id IS NULL OR visibility = 'team'),
    CONSTRAINT fk_workspace_spaces_team FOREIGN KEY (org_id, team_id)
        REFERENCES teams (org_id, id) ON DELETE SET NULL (team_id)
);
CREATE INDEX idx_workspace_spaces_org_id_team_id ON workspace_spaces (org_id, team_id)
    WHERE team_id IS NOT NULL;

CREATE TABLE workspace_space_members (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    space_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL,
    -- True when the member's org role was owner or admin when the row was written. A private
    -- Space writes space#manager@user for a 'member' row with org_admin = true. Org roles do not
    -- change today; a future role change must update this column and the private Space manager
    -- tuples in the same transaction.
    org_admin boolean NOT NULL DEFAULT false,
    added_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_workspace_space_members_org_id_space_id_user_id UNIQUE (org_id, space_id, user_id),
    CONSTRAINT ck_workspace_space_members_role CHECK (role IN ('manager', 'member')),
    CONSTRAINT fk_workspace_space_members_space FOREIGN KEY (org_id, space_id)
        REFERENCES workspace_spaces (org_id, id) ON DELETE CASCADE,
    -- CASCADE: this table reaches organizations only through workspace_spaces (see the comment above
    -- fk_workspace_assets_space).
    CONSTRAINT fk_workspace_space_members_member FOREIGN KEY (org_id, user_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX idx_workspace_space_members_org_id_user_id ON workspace_space_members (org_id, user_id);

CREATE TABLE workspace_assets (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    kind text NOT NULL,
    title text NOT NULL,
    owner_id uuid NOT NULL,
    space_id uuid NULL,
    -- Fixed here for later rows: W4-2a only reads them; W4-2d writes them.
    trashed_at timestamptz NULL,
    purge_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_workspace_assets_org_id_id UNIQUE (org_id, id),
    CONSTRAINT ck_workspace_assets_kind
        CHECK (kind IN ('file', 'doc', 'sheet', 'slide', 'form', 'base')),
    CONSTRAINT ck_workspace_assets_title
        CHECK (char_length(title) BETWEEN 1 AND 255 AND title !~ '[[:cntrl:]]'),
    CONSTRAINT ck_workspace_assets_trash_pair CHECK (
        (trashed_at IS NULL) = (purge_at IS NULL)
        AND (purge_at IS NULL OR purge_at > trashed_at)
    ),
    -- org_members rows are never deleted (only deactivated) and cascade with the org.
    CONSTRAINT fk_workspace_assets_owner FOREIGN KEY (org_id, owner_id)
        REFERENCES org_members (org_id, user_id),
    -- NO ACTION: a Space cannot be deleted while it holds assets; Space deletion is a later row.
    -- NO ACTION is safe under org delete because this table has its own organizations FK, so its
    -- rows are deleted at the first cascade level, before any check queued by a cascade. A table
    -- that reaches the org only through another table must cascade from org_members.
    CONSTRAINT fk_workspace_assets_space FOREIGN KEY (org_id, space_id)
        REFERENCES workspace_spaces (org_id, id)
);
CREATE INDEX idx_workspace_assets_my_drive
    ON workspace_assets (org_id, owner_id, updated_at DESC, id DESC)
    WHERE space_id IS NULL AND trashed_at IS NULL;
CREATE INDEX idx_workspace_assets_space
    ON workspace_assets (org_id, space_id, updated_at DESC, id DESC)
    WHERE space_id IS NOT NULL AND trashed_at IS NULL;
-- The RI checks behind fk_workspace_assets_owner and fk_workspace_assets_space have no trashed_at
-- term, so they cannot use the partial list indexes above.
CREATE INDEX idx_workspace_assets_org_id_owner_id ON workspace_assets (org_id, owner_id);
CREATE INDEX idx_workspace_assets_org_id_space_id ON workspace_assets (org_id, space_id)
    WHERE space_id IS NOT NULL;

CREATE TABLE workspace_asset_stars (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    user_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_workspace_asset_stars_org_id_user_id_asset_id UNIQUE (org_id, user_id, asset_id),
    CONSTRAINT fk_workspace_asset_stars_asset FOREIGN KEY (org_id, asset_id)
        REFERENCES workspace_assets (org_id, id) ON DELETE CASCADE,
    -- CASCADE: this table reaches organizations only through workspace_assets.
    CONSTRAINT fk_workspace_asset_stars_member FOREIGN KEY (org_id, user_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE
);
CREATE INDEX idx_workspace_asset_stars_org_id_asset_id ON workspace_asset_stars (org_id, asset_id);

-- Direct, non-owner grants on one asset. The owner lives in workspace_assets.owner_id. The only
-- writer is achilles_workspace::assets::grants::set_principal_role; W4-2b sharing writes through it.
CREATE TABLE workspace_asset_grants (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    subject_type text NOT NULL,
    subject_id uuid NOT NULL,
    role text NOT NULL,
    granted_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_workspace_asset_grants_subject UNIQUE (org_id, asset_id, subject_type, subject_id),
    CONSTRAINT ck_workspace_asset_grants_subject_type
        CHECK (subject_type IN ('user', 'guest', 'group', 'team')),
    CONSTRAINT ck_workspace_asset_grants_role CHECK (role IN ('editor', 'commenter', 'viewer')),
    CONSTRAINT fk_workspace_asset_grants_asset FOREIGN KEY (org_id, asset_id)
        REFERENCES workspace_assets (org_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_workspace_asset_grants_subject
    ON workspace_asset_grants (org_id, subject_type, subject_id, created_at DESC, asset_id);

-- teams.default_space_id was opaque until now and is always NULL today (PATCH never took it,
-- seed-dev creates teams with auto_space false).
ALTER TABLE teams ADD CONSTRAINT fk_teams_default_space FOREIGN KEY (org_id, default_space_id)
    REFERENCES workspace_spaces (org_id, id) ON DELETE SET NULL (default_space_id);

-- Backfill jobs. Their handlers are registered in achilles-server before the sweeper starts.
-- Teams that asked for a Space before Workspace existed get one.
INSERT INTO scheduled_jobs (id, org_id, kind, dedupe_key, run_at)
SELECT gen_random_uuid(), org_id, 'contacts.team_space_backfill', 'all', now()
FROM teams
WHERE auto_space AND default_space_id IS NULL
GROUP BY org_id;

-- Existing members get their org:<org_id> membership tuples through the tuple writer, with audit.
INSERT INTO scheduled_jobs (id, org_id, kind, dedupe_key, run_at)
SELECT gen_random_uuid(), id, 'contacts.org_member_backfill', 'all', now()
FROM organizations;
