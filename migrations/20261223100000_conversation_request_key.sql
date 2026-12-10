-- Idempotent group create. A client may send an Idempotency-Key with POST /v1/conversations for a
-- channel; the key is stored here, and a retry with the same key from the same creator in the same
-- org returns the first channel instead of creating a second one; the same key with another body is
-- a conflict. request_hash is the sha256 of the canonical request the key was first sent with. Both
-- are NULL for every conversation made without a key, and for every dm and ext_dm (those are already
-- unique by dm_key).
ALTER TABLE conversations ADD COLUMN request_key text NULL;
ALTER TABLE conversations ADD COLUMN request_hash bytea NULL;
ALTER TABLE conversations ADD CONSTRAINT ck_conversations_request_hash
    CHECK ((request_key IS NULL) = (request_hash IS NULL) AND (request_hash IS NULL OR octet_length(request_hash) = 32));
ALTER TABLE conversations ADD CONSTRAINT ck_conversations_request_key
    CHECK (request_key ~ '^[A-Za-z0-9._-]{1,128}$');
ALTER TABLE conversations ADD CONSTRAINT ck_conversations_request_key_channel_only
    CHECK (request_key IS NULL OR kind = 'channel');

CREATE UNIQUE INDEX uq_conversations_org_id_created_by_request_key
    ON conversations (org_id, created_by, request_key)
    WHERE request_key IS NOT NULL;
