-- ReBAC relation tuples for achilles-perm (docs/ARCHITECTURE.md §4.2). Final from W1: W3 swaps the
-- evaluator, never this table. A row reads "subject has relation on object, inside org".
-- Three subject shapes:
--   principal  subject_type user|guest|bot|agent, subject_relation NULL     (user:u1)
--   userset    any object type, subject_relation set                       (team:t1#member)
--   object     any object type, subject_relation NULL, for W3 parent links (space:s1)
CREATE TABLE permission_tuples (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    object_type text NOT NULL,
    object_id uuid NOT NULL,
    relation text NOT NULL,
    subject_type text NOT NULL,
    subject_id uuid NOT NULL,
    subject_relation text NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- Required on every table by docs/conventions.md; a tuple is inserted or deleted, never updated.
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_permission_tuples_names
        CHECK (object_type ~ '^[a-z][a-z0-9_]{0,62}$'
           AND relation ~ '^[a-z][a-z0-9_]{0,62}$'
           AND subject_type ~ '^[a-z][a-z0-9_]{0,62}$'
           AND (subject_relation IS NULL OR subject_relation ~ '^[a-z][a-z0-9_]{0,62}$')),
    CONSTRAINT ck_permission_tuples_object_type
        CHECK (object_type NOT IN ('user', 'guest', 'bot', 'agent')),
    CONSTRAINT ck_permission_tuples_principal_shape
        CHECK (subject_relation IS NULL OR subject_type NOT IN ('user', 'guest', 'bot', 'agent')),
    -- Guest isolation: a guest is never a member of an org or a team, so org-wide and team-wide
    -- usersets can never reach one. achilles-perm enforces the same rule before writing.
    CONSTRAINT ck_permission_tuples_no_guest_on_org_or_team
        CHECK (NOT (subject_type = 'guest' AND object_type IN ('org', 'team'))),
    CONSTRAINT ck_permission_tuples_ids_not_nil
        CHECK (org_id <> '00000000-0000-0000-0000-000000000000'::uuid
           AND object_id <> '00000000-0000-0000-0000-000000000000'::uuid
           AND subject_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    -- Also the forward index: (org_id, object_type, object_id, relation) is its prefix.
    CONSTRAINT uq_permission_tuples_tuple UNIQUE NULLS NOT DISTINCT
        (org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation)
);

-- Reverse lookup: which tuples name this subject (list_objects and the second half of a hop).
CREATE INDEX idx_permission_tuples_org_id_subject
    ON permission_tuples (org_id, subject_type, subject_id, subject_relation, object_type, relation);
