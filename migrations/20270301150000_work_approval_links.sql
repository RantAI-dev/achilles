-- Work v7 item approval gates. Approval decisions live in Requests; Work stores only a
-- projection linked to canonical request steps and revisions.
-- Every table is org-scoped with composite foreign keys and forced transaction-local RLS.

SET LOCAL lock_timeout = '5s';

DO $$
DECLARE constraint_name text;
BEGIN
    FOR constraint_name IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'work_requests'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%service_id%'
    LOOP
        EXECUTE format('ALTER TABLE work_requests DROP CONSTRAINT %I', constraint_name);
    END LOOP;
END $$;
ALTER TABLE work_requests ADD CONSTRAINT work_requests_service_id_check CHECK (service_id IN (
    'work_request', 'purchase_equipment', 'system_access', 'time_off', 'product_feedback',
    'work_approval'
));

ALTER TABLE work_request_steps
    ADD CONSTRAINT uq_work_request_steps_request_revision UNIQUE (org_id, request_id, revision, id);

CREATE TABLE work_approval_links (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    item_id uuid NOT NULL,
    request_id uuid NOT NULL,
    request_step_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN (
        'pending', 'approved', 'changes_requested', 'declined'
    )),
    decided_by uuid,
    decided_at timestamptz,
    reason text,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    UNIQUE (org_id, item_id, request_id),
    FOREIGN KEY (org_id, item_id) REFERENCES tasks(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, request_id) REFERENCES work_requests(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, request_id, revision, request_step_id)
        REFERENCES work_request_steps(org_id, request_id, revision, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, decided_by) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_work_approval_links_item ON work_approval_links(org_id, item_id, id);
CREATE INDEX idx_work_approval_links_request ON work_approval_links(org_id, request_id, id);

ALTER TABLE work_approval_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_approval_links FORCE ROW LEVEL SECURITY;
CREATE POLICY work_org ON work_approval_links
    USING (org_id = nullif(current_setting('achilles.work_org', true), '')::uuid);

-- Contract alias from C01 while the implementation keeps the work_ prefix used by this slice.
CREATE VIEW approval_links WITH (security_invoker = true) AS
    SELECT * FROM work_approval_links;
