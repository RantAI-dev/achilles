-- W1-4: membership deactivation and reporting lines, teams, and external contacts
-- (docs/ARCHITECTURE.md §4.1). Team relations also live in permission_tuples, written by
-- achilles-perm's PgTupleWriter in the same transaction; team_members is the roster for listing.

-- Deactivation is per membership, never users.status, so one org can never lock a person out of
-- another. A manager is always a member of the same org (composite key below).
ALTER TABLE org_members
    ADD COLUMN deactivated_at timestamptz NULL,
    ADD COLUMN manager_id uuid NULL,
    ADD CONSTRAINT ck_org_members_manager_not_self CHECK (manager_id IS DISTINCT FROM user_id),
    ADD CONSTRAINT fk_org_members_manager
        FOREIGN KEY (org_id, manager_id) REFERENCES org_members (org_id, user_id);

CREATE INDEX idx_org_members_org_id_manager_id ON org_members (org_id, manager_id)
    WHERE manager_id IS NOT NULL;

CREATE TABLE teams (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    handle text NOT NULL,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    lead_id uuid NOT NULL,
    auto_space boolean NOT NULL DEFAULT false,
    -- Opaque until W3 creates Spaces; never validated here.
    default_space_id uuid NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_teams_org_id_handle UNIQUE (org_id, handle),
    CONSTRAINT uq_teams_org_id_id UNIQUE (org_id, id),
    CONSTRAINT ck_teams_handle CHECK (handle ~ '^[a-z0-9][a-z0-9_-]{0,49}$'),
    CONSTRAINT ck_teams_name CHECK (char_length(name) BETWEEN 1 AND 120),
    CONSTRAINT ck_teams_description CHECK (char_length(description) <= 500),
    CONSTRAINT fk_teams_lead FOREIGN KEY (org_id, lead_id) REFERENCES org_members (org_id, user_id)
);

CREATE TABLE team_members (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    team_id uuid NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_team_members_team_id_user_id UNIQUE (team_id, user_id),
    CONSTRAINT fk_team_members_team
        FOREIGN KEY (org_id, team_id) REFERENCES teams (org_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_team_members_member
        FOREIGN KEY (org_id, user_id) REFERENCES org_members (org_id, user_id) ON DELETE CASCADE
);

CREATE INDEX idx_team_members_org_id_user_id ON team_members (org_id, user_id);

-- One row per side of a connection, so every row belongs to exactly one org and every query
-- filters by the caller's org_id. An outgoing pending row with no contact_user_id is a "shadow":
-- what a requester sees when the address is unknown or not eligible, indistinguishable from a real
-- request.
CREATE TABLE contact_connections (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    user_id uuid NOT NULL,
    contact_user_id uuid NULL REFERENCES users (id) ON DELETE CASCADE,
    contact_org_id uuid NULL REFERENCES organizations (id) ON DELETE CASCADE,
    contact_email text NOT NULL,
    contact_email_normalized text NOT NULL,
    direction text NOT NULL,
    status text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_contact_connections_member
        FOREIGN KEY (org_id, user_id) REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT uq_contact_connections_org_id_user_id_contact_email_normalized
        UNIQUE (org_id, user_id, contact_email_normalized),
    CONSTRAINT ck_contact_connections_direction CHECK (direction IN ('outgoing', 'incoming')),
    CONSTRAINT ck_contact_connections_status CHECK (status IN ('pending', 'accepted', 'blocked')),
    CONSTRAINT ck_contact_connections_contact_email
        CHECK (char_length(contact_email) BETWEEN 3 AND 254
           AND char_length(contact_email_normalized) BETWEEN 3 AND 254),
    CONSTRAINT ck_contact_connections_contact_pair
        CHECK ((contact_user_id IS NULL) = (contact_org_id IS NULL)),
    CONSTRAINT ck_contact_connections_shadow
        CHECK (contact_user_id IS NOT NULL OR (direction = 'outgoing' AND status = 'pending')),
    CONSTRAINT ck_contact_connections_other_org CHECK (contact_org_id IS DISTINCT FROM org_id),
    CONSTRAINT ck_contact_connections_other_user CHECK (contact_user_id IS DISTINCT FROM user_id)
);

CREATE UNIQUE INDEX uq_contact_connections_org_id_user_id_contact_user_id
    ON contact_connections (org_id, user_id, contact_user_id)
    WHERE contact_user_id IS NOT NULL;

-- The counterpart lookup: "the row whose contact is me".
CREATE INDEX idx_contact_connections_contact_user_id ON contact_connections (contact_user_id, contact_org_id)
    WHERE contact_user_id IS NOT NULL;
