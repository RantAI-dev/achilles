-- Work without an assignee, the manual order of a backlog, the people a comment names, and the
-- images of a work item.

-- Fail fast instead of queueing every work write behind a long transaction. SET LOCAL ends with
-- the migration.
SET LOCAL lock_timeout = '5s';

ALTER TABLE tasks ALTER COLUMN assignee_id DROP NOT NULL;

-- The organization's one manual order, ascending. The default puts new work last without reading
-- another row, and a volatile default fills existing rows one by one while the table is rewritten,
-- which row level security does not filter the way it would an UPDATE. A move takes the middle of
-- two neighbours, so the type must not run out of digits as a float does.
ALTER TABLE tasks
    ADD COLUMN rank numeric NOT NULL DEFAULT (extract(epoch FROM clock_timestamp()) * 1000000);
CREATE INDEX idx_tasks_rank ON tasks (org_id, rank, id);

ALTER TABLE work_comments ADD COLUMN mention_ids uuid[] NOT NULL DEFAULT '{}';

-- A description or a comment names an image as /v1/blobs/<id>; only one registered here is handed
-- out, to the people who can read the item.
CREATE TABLE work_item_images (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    item_id uuid NOT NULL,
    blob_id uuid NOT NULL,
    width int NOT NULL CHECK (width BETWEEN 1 AND 16384),
    height int NOT NULL CHECK (height BETWEEN 1 AND 16384),
    added_by uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, item_id, blob_id),
    FOREIGN KEY (org_id, item_id) REFERENCES tasks (org_id, id) ON DELETE CASCADE,
    -- Unlike an image of a document, this row is the only record that the bytes are used, so it
    -- keeps the blob: blob.reclaim must not remove it.
    FOREIGN KEY (org_id, blob_id) REFERENCES blobs (org_id, id) ON DELETE NO ACTION
);
CREATE INDEX idx_work_item_images_blob ON work_item_images (org_id, blob_id);

ALTER TABLE work_item_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_item_images FORCE ROW LEVEL SECURITY;
CREATE POLICY work_org ON work_item_images
    USING (org_id = nullif(current_setting('achilles.work_org', true), '')::uuid);
