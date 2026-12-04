-- W2-7: the directory profile. A department tree per org, profile fields on each membership, and
-- user groups that span departments (docs/REQUIREMENTS.md §4.2). Group relations also live in
-- permission_tuples (group:{id}#member@user:{id}), written by PgTupleWriter in the same transaction;
-- user_group_members is the roster for listing.

-- The ALTERs below take ACCESS EXCLUSIVE on org_members and permission_tuples; fail fast instead of
-- queueing every permission check behind a long transaction. SET LOCAL ends with the migration.
SET LOCAL lock_timeout = '5s';

-- A forest per org: parent_id NULL is a root. Every reference stays inside one org through the
-- composite keys. The service keeps the tree acyclic and at most 10 levels deep under an advisory
-- lock; the database cannot check a cycle on its own.
CREATE TABLE departments (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    parent_id uuid NULL,
    name text NOT NULL,
    head_id uuid NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_departments_org_id_id UNIQUE (org_id, id),
    CONSTRAINT uq_departments_org_id_parent_id_name UNIQUE NULLS NOT DISTINCT (org_id, parent_id, name),
    CONSTRAINT ck_departments_name CHECK (char_length(name) BETWEEN 1 AND 120),
    CONSTRAINT ck_departments_parent_not_self CHECK (parent_id IS DISTINCT FROM id),
    CONSTRAINT fk_departments_parent
        FOREIGN KEY (org_id, parent_id) REFERENCES departments (org_id, id) ON DELETE RESTRICT,
    CONSTRAINT fk_departments_head
        FOREIGN KEY (org_id, head_id) REFERENCES org_members (org_id, user_id)
        ON DELETE SET NULL (head_id)
);

CREATE INDEX idx_departments_org_id_parent_id ON departments (org_id, parent_id);
CREATE INDEX idx_departments_org_id_head_id ON departments (org_id, head_id)
    WHERE head_id IS NOT NULL;

-- Working hours are minutes from local midnight in the member's time_zone, and work_days is a
-- bitmask with bit 0 = Monday. The three are set together or not at all. Overnight shifts
-- (end before start) are out of scope.
ALTER TABLE org_members
    ADD COLUMN department_id uuid NULL,
    ADD COLUMN job_title text NOT NULL DEFAULT '',
    ADD COLUMN time_zone text NULL,
    ADD COLUMN work_days smallint NULL,
    ADD COLUMN work_start_min smallint NULL,
    ADD COLUMN work_end_min smallint NULL,
    ADD CONSTRAINT fk_org_members_department
        FOREIGN KEY (org_id, department_id) REFERENCES departments (org_id, id) ON DELETE RESTRICT,
    ADD CONSTRAINT ck_org_members_job_title CHECK (char_length(job_title) <= 120),
    ADD CONSTRAINT ck_org_members_time_zone
        CHECK (time_zone IS NULL OR char_length(time_zone) BETWEEN 1 AND 64),
    ADD CONSTRAINT ck_org_members_working_hours CHECK (
        (work_days IS NULL AND work_start_min IS NULL AND work_end_min IS NULL)
        OR (work_days BETWEEN 1 AND 127
            AND work_start_min >= 0
            AND work_start_min < work_end_min
            AND work_end_min <= 1440)
    );

CREATE INDEX idx_org_members_org_id_department_id ON org_members (org_id, department_id)
    WHERE department_id IS NOT NULL;

CREATE TABLE user_groups (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    handle text NOT NULL,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_user_groups_org_id_handle UNIQUE (org_id, handle),
    CONSTRAINT uq_user_groups_org_id_id UNIQUE (org_id, id),
    CONSTRAINT ck_user_groups_handle CHECK (handle ~ '^[a-z0-9][a-z0-9_-]{0,49}$'),
    CONSTRAINT ck_user_groups_name CHECK (char_length(name) BETWEEN 1 AND 120),
    CONSTRAINT ck_user_groups_description CHECK (char_length(description) <= 500)
);

CREATE TABLE user_group_members (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    group_id uuid NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_user_group_members_group_id_user_id UNIQUE (group_id, user_id),
    CONSTRAINT fk_user_group_members_group
        FOREIGN KEY (org_id, group_id) REFERENCES user_groups (org_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_user_group_members_member
        FOREIGN KEY (org_id, user_id) REFERENCES org_members (org_id, user_id) ON DELETE CASCADE
);

CREATE INDEX idx_user_group_members_org_id_user_id ON user_group_members (org_id, user_id);

-- Guest isolation reaches groups too: a guest is never a member of a user group, so a group-wide
-- userset can never reach one. achilles-perm's write guard enforces the same rule before writing.
-- The name stays as it was: crates/achilles-perm/tests/postgres.rs drops this constraint by name.
ALTER TABLE permission_tuples
    DROP CONSTRAINT ck_permission_tuples_no_guest_on_org_or_team,
    ADD CONSTRAINT ck_permission_tuples_no_guest_on_org_or_team
        CHECK (NOT (subject_type = 'guest' AND object_type IN ('org', 'team', 'group')));
