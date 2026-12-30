SET LOCAL lock_timeout = '5s';

CREATE TABLE work_calendar_sources (
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('item', 'project', 'product')),
    source_id uuid NOT NULL,
    item_id uuid GENERATED ALWAYS AS (CASE WHEN kind='item' THEN source_id END) STORED,
    project_id uuid GENERATED ALWAYS AS (CASE WHEN kind='project' THEN source_id END) STORED,
    product_id uuid GENERATED ALWAYS AS (CASE WHEN kind='product' THEN source_id END) STORED,
    PRIMARY KEY (org_id, user_id, kind, source_id),
    FOREIGN KEY (org_id, user_id) REFERENCES org_members(org_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, item_id) REFERENCES tasks(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id) ON DELETE CASCADE
);
ALTER TABLE work_calendar_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_calendar_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY work_org ON work_calendar_sources
    USING (org_id = nullif(current_setting('achilles.work_org', true), '')::uuid);
