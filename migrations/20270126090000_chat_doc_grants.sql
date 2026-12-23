-- A Doc created from a chat: the chat becomes a subject of an asset grant, and the create request
-- gets its own idempotency scope. Both constraints keep every value they allowed before.
SET LOCAL lock_timeout = '5s';
-- Both tables at once, so a request that holds one and asks for the other cannot deadlock this.
-- NOT VALID skips scanning the rows under these locks: the old, narrower lists already hold for them.
LOCK TABLE workspace_asset_grants, idempotency_keys IN ACCESS EXCLUSIVE MODE;

ALTER TABLE workspace_asset_grants
    DROP CONSTRAINT ck_workspace_asset_grants_subject_type,
    ADD CONSTRAINT ck_workspace_asset_grants_subject_type
        CHECK (subject_type IN ('user', 'guest', 'group', 'team', 'conversation')) NOT VALID;

ALTER TABLE idempotency_keys
    DROP CONSTRAINT ck_idempotency_keys_scope,
    ADD CONSTRAINT ck_idempotency_keys_scope CHECK (scope IN (
        'calendar_event_create', 'team_create', 'doc_comment_thread_create', 'doc_comment_create',
        'doc_mention_notify', 'chat_doc_create'
    )) NOT VALID;
