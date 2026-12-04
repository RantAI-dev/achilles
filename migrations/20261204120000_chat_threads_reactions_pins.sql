-- W2-1 PR2: thread stats, pins and a revision on messages, and per-user emoji reactions.
-- A reply is a messages row whose thread_root_id names a top-level message in the same
-- conversation; it takes the conversation seq like any other message (docs/chat.md).

ALTER TABLE messages
    ADD COLUMN reply_count integer NOT NULL DEFAULT 0,
    ADD COLUMN last_reply_at timestamptz NULL,
    ADD COLUMN pinned_at timestamptz NULL,
    ADD COLUMN pinned_by uuid NULL REFERENCES users (id),
    ADD COLUMN rev bigint NOT NULL DEFAULT 0,
    ADD CONSTRAINT ck_messages_reply_count CHECK (reply_count >= 0),
    ADD CONSTRAINT ck_messages_rev CHECK (rev >= 0),
    ADD CONSTRAINT ck_messages_replies_have_no_replies CHECK (thread_root_id IS NULL OR reply_count = 0),
    ADD CONSTRAINT ck_messages_pin_pair CHECK ((pinned_at IS NULL) = (pinned_by IS NULL)),
    ADD CONSTRAINT uq_messages_conversation_id_id UNIQUE (conversation_id, id);

-- A reply's root must live in the reply's own conversation.
ALTER TABLE messages
    ADD CONSTRAINT fk_messages_thread_root_same_conversation
        FOREIGN KEY (conversation_id, thread_root_id) REFERENCES messages (conversation_id, id) ON DELETE CASCADE;

-- Keyset for GET /pins: pinned_at desc, id desc; also counts pins for the 100-pin limit.
CREATE INDEX idx_messages_conversation_id_pinned_at_id
    ON messages (conversation_id, pinned_at DESC, id DESC) WHERE pinned_at IS NOT NULL;

-- One row per (message, user, emoji). org_id is the reactor's own org (ext_dm spans two orgs).
-- id is a UUID v7 and orders reactions and their users by reaction time.
CREATE TABLE message_reactions (
    id uuid NOT NULL,
    message_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    org_id uuid NOT NULL,
    user_id uuid NOT NULL,
    emoji text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT pk_message_reactions PRIMARY KEY (message_id, user_id, emoji),
    CONSTRAINT uq_message_reactions_id UNIQUE (id),
    -- A reaction's conversation_id must be its message's conversation.
    CONSTRAINT fk_message_reactions_message FOREIGN KEY (conversation_id, message_id)
        REFERENCES messages (conversation_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_message_reactions_member FOREIGN KEY (org_id, user_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT ck_message_reactions_emoji CHECK (char_length(emoji) BETWEEN 1 AND 16)
);

CREATE INDEX idx_message_reactions_message_id_id ON message_reactions (message_id, id);
