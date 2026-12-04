-- W2-2: Notification Center (docs/REQUIREMENTS.md §4.1, docs/ARCHITECTURE.md §4.2, §4.3).
-- Notifications are made by achilles-notify from outbox_events through registered NotificationSources.

-- The id of the transaction that wrote each outbox row. A consumer reads rows in (tx_id, id) order and
-- only below pg_snapshot_xmin, so a transaction that commits after a later one is never skipped.
-- Existing rows get this migration's xid, which the 'notify' cursor below already passed.
ALTER TABLE outbox_events ADD COLUMN tx_id xid8 NOT NULL DEFAULT pg_current_xact_id();

CREATE INDEX idx_outbox_events_tx_id_id ON outbox_events (tx_id, id);

-- One cursor per outbox consumer. The dispatcher in achilles-message does not use this table: it
-- works on outbox_events.status. A consumer locks its row (FOR UPDATE) for the whole batch, so two
-- server processes never ingest the same rows.
CREATE TABLE outbox_consumers (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    last_tx_id xid8 NOT NULL,
    last_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_outbox_consumers_name UNIQUE (name)
);

-- The notification consumer starts after everything written before this migration: no replay.
INSERT INTO outbox_consumers (id, name, last_tx_id, last_id)
VALUES ('0193e7a0-0000-7000-8000-000000000001', 'notify', pg_current_xact_id(), 'ffffffff-ffff-ffff-ffff-ffffffffffff');

-- Fail-closed by construction: every row has an explicit recipient that is a member of the row's org.
-- group_key collapses repeats (one unread DM notification per conversation); a read row closes its
-- group, and the next event opens a new row. group_seq orders events inside a group (chat: the
-- message seq): a bump applies only with a higher seq, and a MarkRead up to N closes the group only
-- when group_seq <= N, so the consumer's transaction order cannot mark an unseen message read.
CREATE TABLE notifications (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    recipient_id uuid NOT NULL,
    source text NOT NULL,
    kind text NOT NULL,
    actor_id uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    target_type text NOT NULL,
    target_id uuid NOT NULL,
    target_parent_id uuid NULL,
    preview text NULL,
    group_key text NULL,
    group_seq bigint NULL,
    event_count integer NOT NULL DEFAULT 1,
    source_event_id uuid NOT NULL,
    is_silent boolean NOT NULL,
    read_at timestamptz NULL,
    occurred_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_notifications_org_id_recipient_id FOREIGN KEY (org_id, recipient_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT ck_notifications_source CHECK (source ~ '^[a-z][a-z_]*$'),
    CONSTRAINT ck_notifications_kind CHECK (kind ~ '^[a-z][a-z_]*$'),
    CONSTRAINT ck_notifications_target_type CHECK (target_type ~ '^[a-z][a-z_]*$'),
    CONSTRAINT ck_notifications_preview CHECK (preview IS NULL OR char_length(preview) BETWEEN 1 AND 140),
    CONSTRAINT ck_notifications_group_key CHECK (group_key IS NULL OR char_length(group_key) BETWEEN 1 AND 200),
    CONSTRAINT ck_notifications_event_count CHECK (event_count >= 1),
    CONSTRAINT ck_notifications_group_seq CHECK (group_seq IS NULL OR group_key IS NOT NULL)
);

-- A second guard against ingesting one event twice for the same recipient.
CREATE UNIQUE INDEX uq_notifications_recipient_id_kind_source_event_id
    ON notifications (org_id, recipient_id, source, kind, source_event_id);

CREATE INDEX idx_notifications_org_id_recipient_id_occurred_at_id
    ON notifications (org_id, recipient_id, occurred_at DESC, id DESC);

CREATE INDEX idx_notifications_org_id_recipient_id_unread
    ON notifications (org_id, recipient_id) WHERE read_at IS NULL;

CREATE UNIQUE INDEX uq_notifications_open_group
    ON notifications (org_id, recipient_id, source, kind, group_key)
    WHERE read_at IS NULL AND group_key IS NOT NULL;

-- Per-user, per-org settings. No row means DND off. DND is active while is_dnd_enabled and
-- (dnd_ends_at IS NULL OR dnd_ends_at > now()).
CREATE TABLE notification_settings (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    user_id uuid NOT NULL,
    is_dnd_enabled boolean NOT NULL DEFAULT false,
    dnd_ends_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_notification_settings_org_id_user_id UNIQUE (org_id, user_id),
    CONSTRAINT fk_notification_settings_org_id_user_id FOREIGN KEY (org_id, user_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT ck_notification_settings_dnd_ends_at CHECK (is_dnd_enabled OR dnd_ends_at IS NULL)
);

-- Events the consumer failed on. The cursor moves past a failed event at once, so one bad event never
-- holds the others back; a retry pass re-reads the event by id when next_attempt_at is due, with
-- exponential backoff capped at 60 s. A row is deleted on success and kept with attempts = 10 when the
-- consumer gives up (logged at error with the event id).
CREATE TABLE notification_ingest_failures (
    id uuid PRIMARY KEY,
    event_id uuid NOT NULL REFERENCES outbox_events (id) ON DELETE CASCADE,
    attempts integer NOT NULL,
    next_attempt_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_notification_ingest_failures_event_id UNIQUE (event_id),
    CONSTRAINT ck_notification_ingest_failures_attempts CHECK (attempts BETWEEN 1 AND 10)
);

CREATE INDEX idx_notification_ingest_failures_next_attempt_at
    ON notification_ingest_failures (next_attempt_at) WHERE attempts < 10;
