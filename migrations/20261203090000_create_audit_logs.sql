-- Append-only audit log (docs/ARCHITECTURE.md §6.1), written through achilles-audit. Rows are never
-- changed or removed: the statement trigger at the end refuses UPDATE, DELETE and TRUNCATE for every
-- role that does not disable triggers, even when the statement matches no row.
CREATE TABLE audit_logs (
    id uuid PRIMARY KEY,
    -- NULL for events before an org is known, such as a failed login.
    org_id uuid NULL,
    actor_type text NOT NULL,
    actor_id uuid NULL,
    request_id text NULL,
    action text NOT NULL,
    object_type text NULL,
    object_id uuid NULL,
    outcome text NOT NULL,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- Required on every table by docs/conventions.md; equal to created_at, because rows never change.
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_audit_logs_actor_type
        CHECK (actor_type IN ('user', 'guest', 'bot', 'agent', 'system')),
    CONSTRAINT ck_audit_logs_actor_id
        CHECK ((actor_type = 'system') = (actor_id IS NULL)),
    CONSTRAINT ck_audit_logs_outcome
        CHECK (outcome IN ('succeeded', 'denied', 'blocked', 'failed')),
    CONSTRAINT ck_audit_logs_action
        CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
    CONSTRAINT ck_audit_logs_object
        CHECK ((object_type IS NULL OR object_type ~ '^[a-z][a-z0-9_]{0,62}$')
           AND (object_id IS NULL OR object_type IS NOT NULL)),
    CONSTRAINT ck_audit_logs_request_id
        CHECK (request_id IS NULL OR request_id ~ '^[A-Za-z0-9._-]{1,128}$'),
    CONSTRAINT ck_audit_logs_metadata
        CHECK (jsonb_typeof(metadata) = 'object'),
    CONSTRAINT ck_audit_logs_ids_not_nil
        CHECK (org_id IS DISTINCT FROM '00000000-0000-0000-0000-000000000000'::uuid
           AND actor_id IS DISTINCT FROM '00000000-0000-0000-0000-000000000000'::uuid
           AND object_id IS DISTINCT FROM '00000000-0000-0000-0000-000000000000'::uuid)
);

CREATE INDEX idx_audit_logs_org_id_created_at_id ON audit_logs (org_id, created_at, id);
CREATE INDEX idx_audit_logs_org_id_actor_type_actor_id_created_at
    ON audit_logs (org_id, actor_type, actor_id, created_at);

CREATE FUNCTION audit_logs_reject_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs is append-only; % is not allowed', TG_OP;
END;
$$;

CREATE TRIGGER audit_logs_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_logs
    FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_reject_change();
