-- W1-7: the chat engine (docs/ARCHITECTURE.md §4.3, docs/chat.md). Conversations, their rosters and
-- read cursors, per-conversation sequence counters, messages, attachments, and the outbox that fans
-- events out after commit. Access is decided by achilles-perm tuples on object type 'conversation',
-- written in the same transaction as the roster row; conversation_members is never the access check.

-- channel and dm belong to the creator's org. ext_dm joins two orgs and belongs to neither, so its
-- org_id is NULL; each side reaches it through its own member row and its own tuple.
CREATE TABLE conversations (
    id uuid PRIMARY KEY,
    org_id uuid NULL REFERENCES organizations (id) ON DELETE CASCADE,
    kind text NOT NULL,
    name text NULL,
    description text NOT NULL DEFAULT '',
    -- org:{org_id}:{min_user}:{max_user} for dm; ext:{min_pair}:{max_pair} for ext_dm, where a pair is
    -- {org_id}/{user_id}, so the same two people seen from another pair of orgs get another conversation.
    dm_key text NULL,
    created_by uuid NOT NULL REFERENCES users (id),
    last_message_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_conversations_kind CHECK (kind IN ('channel', 'dm', 'ext_dm')),
    CONSTRAINT ck_conversations_org_by_kind CHECK ((kind = 'ext_dm') = (org_id IS NULL)),
    CONSTRAINT ck_conversations_dm_key_by_kind CHECK ((kind = 'channel') = (dm_key IS NULL)),
    CONSTRAINT ck_conversations_channel_name
        CHECK (kind <> 'channel' OR char_length(name) BETWEEN 1 AND 80),
    CONSTRAINT ck_conversations_dm_no_name CHECK (kind = 'channel' OR name IS NULL),
    CONSTRAINT ck_conversations_description CHECK (char_length(description) <= 500),
    CONSTRAINT ck_conversations_ids_not_nil
        CHECK (id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT uq_conversations_dm_key UNIQUE (dm_key)
);

CREATE INDEX idx_conversations_org_id ON conversations (org_id) WHERE org_id IS NOT NULL;

-- One row per member. org_id is the MEMBER's org, which for an ext_dm differs between the two rows.
CREATE TABLE conversation_members (
    id uuid PRIMARY KEY,
    conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    org_id uuid NOT NULL,
    user_id uuid NOT NULL,
    last_read_seq bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_conversation_members_last_read_seq CHECK (last_read_seq >= 0),
    CONSTRAINT uq_conversation_members_conversation_id_user_id UNIQUE (conversation_id, user_id),
    CONSTRAINT fk_conversation_members_member
        FOREIGN KEY (org_id, user_id) REFERENCES org_members (org_id, user_id) ON DELETE CASCADE
);

CREATE INDEX idx_conversation_members_org_id_user_id
    ON conversation_members (org_id, user_id, conversation_id);

-- The per-conversation seq allocator: UPDATE ... SET last_seq = last_seq + 1 RETURNING last_seq under
-- a row lock. fillfactor leaves room for HOT updates on this hot row.
CREATE TABLE chat_channel_counters (
    conversation_id uuid PRIMARY KEY REFERENCES conversations (id) ON DELETE CASCADE,
    last_seq bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_chat_channel_counters_last_seq CHECK (last_seq >= 0)
) WITH (fillfactor = 70);

-- seq is contiguous from 1 per conversation. client_msg_id is the sender's Idempotency-Key and
-- request_hash the sha256 of the canonical request it was first sent with. kind, payload and
-- thread_root_id exist for W2 (cards, threads); W1 writes 'text', NULL and NULL.
CREATE TABLE messages (
    id uuid PRIMARY KEY,
    conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    seq bigint NOT NULL,
    sender_org_id uuid NOT NULL,
    sender_id uuid NOT NULL,
    client_msg_id text NOT NULL,
    request_hash bytea NOT NULL,
    kind text NOT NULL DEFAULT 'text',
    body text NOT NULL,
    payload jsonb NULL,
    thread_root_id uuid NULL REFERENCES messages (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_messages_seq CHECK (seq > 0),
    CONSTRAINT ck_messages_client_msg_id CHECK (client_msg_id ~ '^[A-Za-z0-9._-]{1,128}$'),
    CONSTRAINT ck_messages_request_hash CHECK (octet_length(request_hash) = 32),
    CONSTRAINT ck_messages_kind CHECK (kind IN ('text', 'system', 'card')),
    CONSTRAINT ck_messages_body CHECK (char_length(body) <= 4000),
    CONSTRAINT uq_messages_conversation_id_seq UNIQUE (conversation_id, seq),
    CONSTRAINT uq_messages_conversation_id_sender_id_client_msg_id
        UNIQUE (conversation_id, sender_id, client_msg_id),
    CONSTRAINT fk_messages_sender
        FOREIGN KEY (sender_org_id, sender_id) REFERENCES org_members (org_id, user_id)
);

CREATE INDEX idx_messages_conversation_id_thread_root_id_seq
    ON messages (conversation_id, thread_root_id, seq) WHERE thread_root_id IS NOT NULL;

-- A blob attached to a message. Members download it through the conversation, never through a blob
-- tuple, so a guest (no userset hop) and an ext_dm peer (another org) can both reach it.
CREATE TABLE message_attachments (
    id uuid PRIMARY KEY,
    message_id uuid NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
    conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    blob_id uuid NOT NULL REFERENCES blobs (id),
    blob_org_id uuid NOT NULL,
    position smallint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_message_attachments_position CHECK (position BETWEEN 0 AND 9),
    CONSTRAINT uq_message_attachments_message_id_blob_id UNIQUE (message_id, blob_id),
    CONSTRAINT uq_message_attachments_message_id_position UNIQUE (message_id, position)
);

CREATE INDEX idx_message_attachments_conversation_id_blob_id
    ON message_attachments (conversation_id, blob_id);

-- Durable domain events, inserted in the transaction that makes the change and published to sockets
-- only after commit (at least once). id is a UUID v7 made after the conversation's counter lock, so
-- within one conversation id order is seq order. A row with a target goes to that one (org, user)
-- only; otherwise to every active member of the conversation named by aggregate_id. Rows are kept:
-- W2-3 search reads them.
CREATE TABLE outbox_events (
    id uuid PRIMARY KEY,
    org_id uuid NULL,
    event_type text NOT NULL,
    aggregate_type text NOT NULL,
    aggregate_id uuid NOT NULL,
    target_org_id uuid NULL,
    target_user_id uuid NULL,
    payload jsonb NOT NULL,
    status text NOT NULL DEFAULT 'pending',
    attempts integer NOT NULL DEFAULT 0,
    available_at timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_outbox_events_event_type CHECK (event_type ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'),
    CONSTRAINT ck_outbox_events_status CHECK (status IN ('pending', 'published', 'failed')),
    CONSTRAINT ck_outbox_events_attempts CHECK (attempts >= 0),
    CONSTRAINT ck_outbox_events_published_at CHECK ((status = 'published') = (published_at IS NOT NULL)),
    CONSTRAINT ck_outbox_events_target CHECK ((target_org_id IS NULL) = (target_user_id IS NULL))
);

CREATE INDEX idx_outbox_events_available_at_id ON outbox_events (available_at, id)
    WHERE status = 'pending';
