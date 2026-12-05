-- W2-13: group setting "new members can see chat history". The cut is a seq, not a time: seq is
-- assigned under the channel counter lock, so a join that reads last_seq under the same lock is
-- ordered exactly against every send. A member sees a message when its thread_seq is above the
-- member's hidden_through_seq; 0 means the whole history.

ALTER TABLE conversations
    ADD COLUMN history_visible_to_new_members boolean NOT NULL DEFAULT true,
    ADD CONSTRAINT ck_conversations_history_visibility_channel_only
        CHECK (kind = 'channel' OR history_visible_to_new_members);

-- Set at join under the counter lock: 0 when the setting is on, the counter's last_seq when it is
-- off. Turning the setting on resets every row to 0; turning it off writes no roster row. A join
-- also starts last_read_seq at the cut, so the check below holds for every writer.
ALTER TABLE conversation_members
    ADD COLUMN hidden_through_seq bigint NOT NULL DEFAULT 0,
    ADD CONSTRAINT ck_conversation_members_hidden_through_seq
        CHECK (hidden_through_seq >= 0 AND last_read_seq >= hidden_through_seq);

-- The seq of the thread's root: the root's seq for a reply, the message's own seq otherwise. A reply
-- to a hidden root is hidden with it. Neither seq nor the root ever changes, so neither does this.
ALTER TABLE messages ADD COLUMN thread_seq bigint NULL;

-- backfill:start
UPDATE messages m
SET thread_seq = COALESCE(
    (SELECT r.seq FROM messages r WHERE r.id = m.thread_root_id),
    m.seq
);
-- backfill:end

ALTER TABLE messages
    ALTER COLUMN thread_seq SET NOT NULL,
    ADD CONSTRAINT ck_messages_thread_seq CHECK (
        (thread_root_id IS NULL AND thread_seq = seq)
        OR (thread_root_id IS NOT NULL AND thread_seq < seq)
    );

-- Writers may leave thread_seq out; the trigger derives it from the root, so no insert can get it
-- wrong. An explicit value still has to pass the CHECK above.
CREATE FUNCTION messages_set_thread_seq() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.thread_seq IS NULL THEN
        NEW.thread_seq := COALESCE(
            (SELECT r.seq FROM messages r WHERE r.id = NEW.thread_root_id),
            NEW.seq
        );
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_messages_set_thread_seq
    BEFORE INSERT ON messages
    FOR EACH ROW EXECUTE FUNCTION messages_set_thread_seq();

-- Unread for a member with a cut subtracts the replies to hidden roots that arrived after the read
-- cursor; this index keeps that count to the replies only.
CREATE INDEX idx_messages_conversation_id_seq_replies
    ON messages (conversation_id, seq) INCLUDE (thread_seq)
    WHERE thread_root_id IS NOT NULL;

-- Recipients of message.created, message.updated and targeted rows about a message are resolved at
-- publish time; the dispatcher drops a recipient whose cut hides this thread_seq. NULL for events
-- that are not about one message.
ALTER TABLE outbox_events ADD COLUMN thread_seq bigint NULL;
