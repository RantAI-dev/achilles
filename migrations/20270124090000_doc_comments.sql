-- Docs comments: threads anchored to a range of a document, and the comments in them.

-- Fail fast instead of queueing every asset write behind a long transaction. SET LOCAL ends with
-- the migration.
SET LOCAL lock_timeout = '5s';

-- Take the table locks the DDL needs up front, in request lock order, so a live transaction cannot
-- deadlock with this migration.
LOCK TABLE organizations, users, workspace_assets IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE idempotency_keys IN ACCESS EXCLUSIVE MODE;

CREATE TABLE doc_comment_threads (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    -- Yjs v1 encoded relative positions. The server never resolves them against the document.
    anchor_start bytea NOT NULL,
    anchor_end bytea NOT NULL,
    -- The document generation the client had when it made the anchor.
    generation bigint NOT NULL,
    quoted_text text NOT NULL,
    created_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    resolved_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    resolved_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_doc_comment_threads_org_id_asset_id_id UNIQUE (org_id, asset_id, id),
    CONSTRAINT ck_doc_comment_threads_anchor_start CHECK (octet_length(anchor_start) BETWEEN 1 AND 128),
    CONSTRAINT ck_doc_comment_threads_anchor_end CHECK (octet_length(anchor_end) BETWEEN 1 AND 128),
    CONSTRAINT ck_doc_comment_threads_generation CHECK (generation >= 1),
    CONSTRAINT ck_doc_comment_threads_quoted_text CHECK (char_length(quoted_text) BETWEEN 1 AND 500),
    CONSTRAINT fk_doc_comment_threads_asset FOREIGN KEY (org_id, asset_id)
        REFERENCES workspace_assets (org_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_doc_comment_threads_org_id_asset_id_created_at_id
    ON doc_comment_threads (org_id, asset_id, created_at DESC, id DESC);

CREATE TABLE doc_comments (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    thread_id uuid NOT NULL,
    -- The comment that opened the thread. Deleting it deletes the thread.
    is_root boolean NOT NULL,
    author_id uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    body text NOT NULL,
    mention_user_ids uuid[] NOT NULL DEFAULT '{}',
    edited_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_doc_comments_body CHECK (char_length(body) BETWEEN 1 AND 4000),
    CONSTRAINT ck_doc_comments_mention_user_ids CHECK (cardinality(mention_user_ids) <= 20),
    CONSTRAINT fk_doc_comments_thread FOREIGN KEY (org_id, asset_id, thread_id)
        REFERENCES doc_comment_threads (org_id, asset_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX uq_doc_comments_org_id_thread_id_root
    ON doc_comments (org_id, thread_id)
    WHERE is_root;

CREATE INDEX idx_doc_comments_org_id_thread_id_created_at_id
    ON doc_comments (org_id, thread_id, created_at, id);

ALTER TABLE idempotency_keys
    DROP CONSTRAINT ck_idempotency_keys_scope,
    ADD CONSTRAINT ck_idempotency_keys_scope CHECK (scope IN (
        'calendar_event_create',
        'team_create',
        'doc_comment_thread_create',
        'doc_comment_create',
        'doc_mention_notify'
    ));
