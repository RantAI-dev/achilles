-- Work v7 Schedule time: one private Calendar event per explicit time block.
-- No Work title or description is copied here; Calendar remains the source of truth for event
-- time, title, cancellation and visibility. Rows are org-scoped with forced transaction-local RLS.
SET LOCAL lock_timeout = '5s';

CREATE TABLE work_time_blocks (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    item_id uuid NOT NULL,
    event_id uuid NOT NULL,
    organizer_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'cancelled')),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    source_event_version bigint NOT NULL DEFAULT 1 CHECK (source_event_version > 0),
    operation_key text NOT NULL CHECK (char_length(operation_key) BETWEEN 1 AND 128),
    request_hash text NOT NULL CHECK (char_length(request_hash) = 64),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    UNIQUE (org_id, event_id),
    UNIQUE (org_id, organizer_id, item_id, operation_key),
    FOREIGN KEY (org_id, item_id) REFERENCES tasks (org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, organizer_id) REFERENCES org_members (org_id, user_id)
);
CREATE INDEX idx_work_time_blocks_item
    ON work_time_blocks (org_id, item_id, organizer_id, created_at, id);
CREATE INDEX idx_work_time_blocks_organizer
    ON work_time_blocks (org_id, organizer_id, created_at, id);

ALTER TABLE work_time_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_time_blocks FORCE ROW LEVEL SECURITY;
CREATE POLICY work_org ON work_time_blocks
    USING (org_id = nullif(current_setting('achilles.work_org', true), '')::uuid);
