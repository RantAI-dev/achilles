-- Share links on one asset (W4-2b, PR C). A link gives a role to anyone of the org who opens its
-- token; it never writes a grant or a tuple. The token is 32 random bytes shown once, at create;
-- only its sha256 is stored, so a database read yields no usable link.
CREATE TABLE workspace_share_links (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    -- sha256 of the 43-character token. UNIQUE gives the open path its lookup index.
    token_hash bytea NOT NULL,
    role text NOT NULL,
    audience text NOT NULL,
    -- NULL means no expiry. The service refuses a past or over-365-day value at create and PATCH;
    -- a row can still hold a past instant, which the access check treats as expired.
    expires_at timestamptz NULL,
    created_by uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    -- Set together by a revoke, or cleared together, never one without the other.
    revoked_at timestamptz NULL,
    -- CASCADE, not SET NULL: SET NULL would break the pair CHECK below, and a revoked link grants
    -- nothing, so deleting its revoker may delete the row.
    revoked_by uuid NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_workspace_share_links_token_hash UNIQUE (token_hash),
    CONSTRAINT uq_workspace_share_links_org_id_id UNIQUE (org_id, id),
    CONSTRAINT ck_workspace_share_links_token_hash CHECK (octet_length(token_hash) = 32),
    CONSTRAINT ck_workspace_share_links_role CHECK (role IN ('editor', 'commenter', 'viewer')),
    CONSTRAINT ck_workspace_share_links_audience
        CHECK (audience IN ('members', 'members_and_guests')),
    CONSTRAINT ck_workspace_share_links_revoke_pair CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
    -- CASCADE: the asset's trash purge removes its links with it.
    CONSTRAINT fk_workspace_share_links_asset FOREIGN KEY (org_id, asset_id)
        REFERENCES workspace_assets (org_id, id) ON DELETE CASCADE
);
-- Live links per asset: the 20-link cap counts these while the asset row is locked.
CREATE INDEX idx_workspace_share_links_live
    ON workspace_share_links (org_id, asset_id, created_at DESC, id DESC)
    WHERE revoked_at IS NULL;

-- Who opened a link. The first open inserts the row; a later open moves last_used_at. The
-- share_link.revoked aggregate handler delivers to exactly these users. org_id is the link's org:
-- the composite key below makes a use row of another org's link impossible, and every reader
-- filters on it too.
CREATE TABLE workspace_share_link_uses (
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    link_id uuid NOT NULL,
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    first_used_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_workspace_share_link_uses PRIMARY KEY (link_id, user_id),
    CONSTRAINT fk_workspace_share_link_uses_link FOREIGN KEY (org_id, link_id)
        REFERENCES workspace_share_links (org_id, id) ON DELETE CASCADE,
    CONSTRAINT ck_workspace_share_link_uses_order CHECK (last_used_at >= first_used_at)
);
