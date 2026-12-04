-- W2-1 PR3b: external groups and the chat.poll card (docs/chat.md "W2-1 additions (PR3b)").
-- Every statement is additive, and existing rows satisfy the new constraint. sqlx runs this whole
-- file in one transaction, so the VALIDATE below holds the ACCESS EXCLUSIVE lock that ADD CONSTRAINT
-- took on conversations until the file commits; that is acceptable at today's table size.

ALTER TABLE conversations
    ADD COLUMN is_external boolean NOT NULL DEFAULT false;

ALTER TABLE conversations
    ADD CONSTRAINT ck_conversations_external_is_channel CHECK (NOT is_external OR kind = 'channel') NOT VALID;

ALTER TABLE conversations VALIDATE CONSTRAINT ck_conversations_external_is_channel;

-- One vote per voter on a chat.poll card. The card's payload keeps the question, the options and
-- closedAt; the votes live here so a vote does not rewrite every other vote.
CREATE TABLE chat_poll_votes (
    message_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    voter_org_id uuid NOT NULL,
    voter_id uuid NOT NULL,
    option_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_chat_poll_votes PRIMARY KEY (message_id, voter_id),
    CONSTRAINT ck_chat_poll_votes_option_id CHECK (option_id ~ '^o[0-9]{1,2}$'),
    CONSTRAINT fk_chat_poll_votes_message
        FOREIGN KEY (conversation_id, message_id) REFERENCES messages (conversation_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_chat_poll_votes_voter
        FOREIGN KEY (voter_org_id, voter_id) REFERENCES org_members (org_id, user_id)
);

-- The voter query reads a poll's votes by message and option and orders by voter_id; the FK index
-- covers lookups on (voter_org_id, voter_id) from the org_members side.
CREATE INDEX idx_chat_poll_votes_message_id_option_id_voter_id
    ON chat_poll_votes (message_id, option_id, voter_id);

CREATE INDEX idx_chat_poll_votes_voter_org_id_voter_id
    ON chat_poll_votes (voter_org_id, voter_id);
