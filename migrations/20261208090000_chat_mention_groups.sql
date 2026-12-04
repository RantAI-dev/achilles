-- W2-12: @UserGroup mentions on messages. Additive: existing rows get an empty array, which
-- satisfies both constraints. Only text messages may mention a group, as with user mentions.

ALTER TABLE messages
    ADD COLUMN mention_group_ids uuid[] NOT NULL DEFAULT '{}';

ALTER TABLE messages
    ADD CONSTRAINT ck_messages_mention_group_ids
        CHECK (cardinality(mention_group_ids) <= 10
               AND (kind = 'text' OR cardinality(mention_group_ids) = 0)) NOT VALID;

ALTER TABLE messages VALIDATE CONSTRAINT ck_messages_mention_group_ids;
