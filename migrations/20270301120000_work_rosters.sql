-- Work v7 rosters: context team links, local participants, direct contributors,
-- team workflow settings, personal pins, and roster history.
-- People (`teams`, `team_members`) remains the canonical directory; linking never alters ACLs.

SET LOCAL lock_timeout = '5s';

CREATE TABLE work_team_links (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid,
    product_id uuid,
    team_id uuid NOT NULL,
    responsibility text NOT NULL CHECK (char_length(btrim(responsibility)) BETWEEN 1 AND 96),
    contact_id uuid NOT NULL,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    ended_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(project_id, product_id) = 1),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id),
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id),
    FOREIGN KEY (org_id, team_id) REFERENCES teams(org_id, id)
);
CREATE UNIQUE INDEX uq_work_team_links_project
    ON work_team_links(org_id, project_id, team_id)
    WHERE project_id IS NOT NULL AND ended_at IS NULL;
CREATE UNIQUE INDEX uq_work_team_links_product
    ON work_team_links(org_id, product_id, team_id)
    WHERE product_id IS NOT NULL AND ended_at IS NULL;
CREATE INDEX idx_work_team_links_team
    ON work_team_links(org_id, team_id, id)
    WHERE ended_at IS NULL;

CREATE TABLE work_team_participants (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    link_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role_label text NOT NULL CHECK (char_length(btrim(role_label)) BETWEEN 1 AND 60),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, link_id, user_id),
    FOREIGN KEY (org_id, link_id) REFERENCES work_team_links(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, user_id) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_work_team_participants_user
    ON work_team_participants(org_id, user_id, link_id);

-- Contact must be a participant with a local role in the same link (verified at commit).
ALTER TABLE work_team_links
    ADD CONSTRAINT fk_work_team_links_contact_participant
    FOREIGN KEY (org_id, id, contact_id)
    REFERENCES work_team_participants(org_id, link_id, user_id)
    DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE work_contributors (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid,
    product_id uuid,
    user_id uuid NOT NULL,
    role_label text NOT NULL CHECK (char_length(btrim(role_label)) BETWEEN 1 AND 60),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    ended_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(project_id, product_id) = 1),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id),
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id),
    FOREIGN KEY (org_id, user_id) REFERENCES org_members(org_id, user_id)
);
CREATE UNIQUE INDEX uq_work_contributors_project
    ON work_contributors(org_id, project_id, user_id)
    WHERE project_id IS NOT NULL AND ended_at IS NULL;
CREATE UNIQUE INDEX uq_work_contributors_product
    ON work_contributors(org_id, product_id, user_id)
    WHERE product_id IS NOT NULL AND ended_at IS NULL;
CREATE INDEX idx_work_contributors_user
    ON work_contributors(org_id, user_id, id)
    WHERE ended_at IS NULL;

CREATE TABLE work_team_settings (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    team_id uuid NOT NULL,
    template text NOT NULL CHECK (char_length(btrim(template)) BETWEEN 1 AND 60),
    default_view text NOT NULL CHECK (char_length(btrim(default_view)) BETWEEN 1 AND 60),
    default_type_id text NOT NULL CHECK (char_length(btrim(default_type_id)) BETWEEN 1 AND 60),
    stages jsonb NOT NULL CHECK (jsonb_typeof(stages) = 'object'),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, team_id),
    FOREIGN KEY (org_id, team_id) REFERENCES teams(org_id, id) ON DELETE CASCADE
);

CREATE TABLE work_team_pins (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    team_id uuid NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, user_id, team_id),
    FOREIGN KEY (org_id, team_id) REFERENCES teams(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, user_id) REFERENCES org_members(org_id, user_id) ON DELETE CASCADE
);

CREATE TABLE work_roster_history (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    actor_id uuid NOT NULL,
    link_id uuid,
    contributor_id uuid,
    version bigint NOT NULL CHECK (version > 0),
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(link_id, contributor_id) = 1),
    FOREIGN KEY (org_id, actor_id) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, link_id) REFERENCES work_team_links(org_id, id),
    FOREIGN KEY (org_id, contributor_id) REFERENCES work_contributors(org_id, id)
);
CREATE UNIQUE INDEX uq_work_roster_history_link
    ON work_roster_history(org_id, link_id, version)
    WHERE link_id IS NOT NULL;
CREATE UNIQUE INDEX uq_work_roster_history_contributor
    ON work_roster_history(org_id, contributor_id, version)
    WHERE contributor_id IS NOT NULL;

-- Enforce tenant isolation on every roster table via the transaction-local setting.
DO $$
DECLARE relation_name text;
BEGIN
    FOREACH relation_name IN ARRAY ARRAY[
        'work_team_links',
        'work_team_participants',
        'work_contributors',
        'work_team_settings',
        'work_team_pins',
        'work_roster_history'
    ] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation_name);
        EXECUTE format(
            'CREATE POLICY work_org ON %I USING (org_id = nullif(current_setting(''achilles.work_org'', true), '''')::uuid)',
            relation_name
        );
    END LOOP;
END $$;
