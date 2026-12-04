-- W2-1 PR3a: mentions and Urgent/Buzz with receipts on messages, and the rules for non-text kinds
-- (docs/chat.md "W2-1 additions (PR3a)"). Every statement is additive; existing rows satisfy every
-- new constraint. sqlx runs this whole file in one transaction, so the VALIDATE scans below still
-- hold the ACCESS EXCLUSIVE lock that ADD CONSTRAINT took on messages until the file commits; that
-- is acceptable at today's table size. A large table would need the VALIDATEs in a later file.

ALTER TABLE messages
    ADD COLUMN mention_user_ids uuid[] NOT NULL DEFAULT '{}',
    ADD COLUMN has_mention_all boolean NOT NULL DEFAULT false,
    ADD COLUMN buzzed_at timestamptz NULL;

ALTER TABLE messages
    ADD CONSTRAINT ck_messages_mention_user_ids CHECK (cardinality(mention_user_ids) <= 50) NOT VALID,
    ADD CONSTRAINT ck_messages_payload_by_kind CHECK ((kind = 'text') = (payload IS NULL)) NOT VALID,
    ADD CONSTRAINT ck_messages_payload_size
        CHECK (payload IS NULL OR octet_length(payload::text) <= 65536) NOT VALID,
    ADD CONSTRAINT ck_messages_mentions_text_only
        CHECK (kind = 'text' OR (cardinality(mention_user_ids) = 0 AND NOT has_mention_all)) NOT VALID,
    ADD CONSTRAINT ck_messages_non_text_top_level CHECK (kind = 'text' OR thread_root_id IS NULL) NOT VALID,
    ADD CONSTRAINT ck_messages_system_not_buzzed CHECK (kind <> 'system' OR buzzed_at IS NULL) NOT VALID;

ALTER TABLE messages VALIDATE CONSTRAINT ck_messages_mention_user_ids;
ALTER TABLE messages VALIDATE CONSTRAINT ck_messages_payload_by_kind;
ALTER TABLE messages VALIDATE CONSTRAINT ck_messages_payload_size;
ALTER TABLE messages VALIDATE CONSTRAINT ck_messages_mentions_text_only;
ALTER TABLE messages VALIDATE CONSTRAINT ck_messages_non_text_top_level;
ALTER TABLE messages VALIDATE CONSTRAINT ck_messages_system_not_buzzed;

-- One row per buzz call. client_key is the Idempotency-Key, request_hash the sha256 of the
-- normalized request (isAll, sorted recipientIds).
CREATE TABLE message_buzzes (
    id uuid PRIMARY KEY,
    conversation_id uuid NOT NULL,
    message_id uuid NOT NULL,
    sender_org_id uuid NOT NULL,
    sender_id uuid NOT NULL,
    is_all boolean NOT NULL,
    client_key text NOT NULL,
    request_hash bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT fk_message_buzzes_message FOREIGN KEY (conversation_id, message_id)
        REFERENCES messages (conversation_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_message_buzzes_sender FOREIGN KEY (sender_org_id, sender_id)
        REFERENCES org_members (org_id, user_id),
    CONSTRAINT ck_message_buzzes_client_key CHECK (client_key ~ '^[A-Za-z0-9._-]{1,128}$'),
    CONSTRAINT ck_message_buzzes_request_hash CHECK (octet_length(request_hash) = 32),
    CONSTRAINT uq_message_buzzes_message_id_sender_id_client_key UNIQUE (message_id, sender_id, client_key)
);

CREATE INDEX idx_message_buzzes_message_id_id ON message_buzzes (message_id, id);

-- One row per (buzz, recipient). org_id is the recipient's own org. Rows of former members stay and
-- read paths ignore rows older than the recipient's current roster row. No FK to
-- conversation_members, so a leave never cascades into buzz rows and the lock order stays one-way.
CREATE TABLE message_buzz_recipients (
    id uuid NOT NULL,
    buzz_id uuid NOT NULL REFERENCES message_buzzes (id) ON DELETE CASCADE,
    conversation_id uuid NOT NULL,
    message_id uuid NOT NULL,
    org_id uuid NOT NULL,
    user_id uuid NOT NULL,
    acknowledged_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT pk_message_buzz_recipients PRIMARY KEY (buzz_id, user_id),
    CONSTRAINT uq_message_buzz_recipients_id UNIQUE (id),
    CONSTRAINT fk_message_buzz_recipients_message FOREIGN KEY (conversation_id, message_id)
        REFERENCES messages (conversation_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_message_buzz_recipients_member FOREIGN KEY (org_id, user_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE
);

-- The caller's pending list (GET /v1/buzzes) and the acknowledgement UPDATE.
CREATE INDEX idx_message_buzz_recipients_org_id_user_id_id
    ON message_buzz_recipients (org_id, user_id, id DESC) WHERE acknowledged_at IS NULL;
CREATE INDEX idx_message_buzz_recipients_message_id_user_id
    ON message_buzz_recipients (message_id, user_id);
