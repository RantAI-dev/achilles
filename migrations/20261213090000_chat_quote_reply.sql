-- W2-17: quote reply. A message may quote an earlier message of the same conversation. The quote
-- summary is computed for each reader at read time from the quoted row, so only the reference is
-- stored here, never the quoted content.

ALTER TABLE messages
    ADD COLUMN reply_to_message_id uuid NULL,
    -- The composite key keeps a quote inside its own conversation. NO ACTION is checked at the end of
    -- the statement, so a conversation purge still deletes quoted and quoting rows together; a
    -- single-message delete must be a soft delete that keeps the row (docs/chat.md, W2-17).
    ADD CONSTRAINT fk_messages_conversation_id_reply_to_message_id
        FOREIGN KEY (conversation_id, reply_to_message_id) REFERENCES messages (conversation_id, id)
        ON DELETE NO ACTION,
    ADD CONSTRAINT ck_messages_reply_to_not_self
        CHECK (reply_to_message_id IS NULL OR reply_to_message_id <> id),
    -- Only a member's own text message can quote; system and card messages never do.
    ADD CONSTRAINT ck_messages_reply_to_text
        CHECK (reply_to_message_id IS NULL OR kind = 'text');

-- Backs the foreign key when a quoted row is deleted (a conversation purge).
CREATE INDEX idx_messages_conversation_id_reply_to_message_id
    ON messages (conversation_id, reply_to_message_id)
    WHERE reply_to_message_id IS NOT NULL;

-- The thread_seq of the message quoted by the event's message, on message.created and
-- message.updated rows. The dispatcher sends the unavailable quote summary to each recipient whose
-- cut is at or above it (W2-13).
ALTER TABLE outbox_events ADD COLUMN quoted_thread_seq bigint NULL;
