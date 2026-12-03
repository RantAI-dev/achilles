-- W1-2: identity, membership, sessions and one-time auth tokens (docs/ARCHITECTURE.md §4.1).
-- Ids are UUID v7 made by the server. Every time comparison runs in SQL against now().

CREATE TABLE organizations (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_organizations_name CHECK (char_length(name) BETWEEN 1 AND 200)
);

-- A global identity across organizations. password_hash is an argon2id PHC string, NULL until an
-- invite is accepted.
CREATE TABLE users (
    id uuid PRIMARY KEY,
    display_name text NOT NULL,
    password_hash text NULL,
    status text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_users_display_name CHECK (char_length(display_name) BETWEEN 1 AND 200),
    CONSTRAINT ck_users_status CHECK (status IN ('invited', 'active', 'deactivated')),
    CONSTRAINT ck_users_active_has_password CHECK (status <> 'active' OR password_hash IS NOT NULL)
);

-- Login emails. email_normalized is trim + NFKC + lowercase and is unique across all users, so one
-- address can never belong to two accounts. verified_at stays NULL until email verification (TE-1).
CREATE TABLE user_emails (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    email text NOT NULL,
    email_normalized text NOT NULL,
    is_primary boolean NOT NULL,
    verified_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_user_emails_email_normalized UNIQUE (email_normalized),
    CONSTRAINT ck_user_emails_email_normalized CHECK (char_length(email_normalized) BETWEEN 3 AND 254)
);

CREATE UNIQUE INDEX uq_user_emails_user_id_primary ON user_emails (user_id) WHERE is_primary;

CREATE TABLE org_members (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_org_members_org_id_user_id UNIQUE (org_id, user_id),
    CONSTRAINT ck_org_members_role CHECK (role IN ('owner', 'admin', 'member', 'guest'))
);

CREATE INDEX idx_org_members_user_id ON org_members (user_id);

-- Opaque web sessions. Only sha256(token) is stored; the token itself lives in the cookie.
CREATE TABLE sessions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    token_hash bytea NOT NULL,
    expires_at timestamptz NOT NULL,
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz NULL,
    ip_address text NULL,
    user_agent text NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_sessions_token_hash UNIQUE (token_hash),
    CONSTRAINT ck_sessions_token_hash CHECK (octet_length(token_hash) = 32)
);

CREATE INDEX idx_sessions_user_id ON sessions (user_id);

-- One-time invite and password reset tokens. Only sha256(token) is stored.
CREATE TABLE auth_tokens (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    kind text NOT NULL,
    token_hash bytea NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz NULL,
    created_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_auth_tokens_token_hash UNIQUE (token_hash),
    CONSTRAINT ck_auth_tokens_kind CHECK (kind IN ('invite', 'password_reset')),
    CONSTRAINT ck_auth_tokens_token_hash CHECK (octet_length(token_hash) = 32)
);

CREATE INDEX idx_auth_tokens_user_id_kind ON auth_tokens (user_id, kind);
