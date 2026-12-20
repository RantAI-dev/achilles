CREATE TABLE idempotency_keys (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    actor_id uuid NOT NULL,
    scope text NOT NULL,
    request_key text NOT NULL,
    request_hash bytea NOT NULL,
    resource_id uuid NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_idempotency_keys_org_id_actor_id_scope_request_key
        UNIQUE (org_id, actor_id, scope, request_key),
    CONSTRAINT fk_idempotency_keys_actor
        FOREIGN KEY (org_id, actor_id) REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT ck_idempotency_keys_scope
        CHECK (scope IN ('calendar_event_create', 'team_create')),
    CONSTRAINT ck_idempotency_keys_request_key
        CHECK (request_key ~ '^[A-Za-z0-9._-]{1,128}$' AND NOT starts_with(request_key, 'sys.')),
    CONSTRAINT ck_idempotency_keys_request_hash
        CHECK (octet_length(request_hash) = 32)
);
CREATE INDEX idx_idempotency_keys_expires_at ON idempotency_keys (expires_at);
