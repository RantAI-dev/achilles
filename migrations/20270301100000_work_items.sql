SET LOCAL lock_timeout = '5s';

ALTER TABLE tasks
    ADD COLUMN is_archived boolean NOT NULL DEFAULT false,
    ADD COLUMN labels text[] NOT NULL DEFAULT '{}',
    ADD COLUMN published_at timestamptz;

CREATE INDEX idx_tasks_due ON tasks (org_id, due_on, id);
CREATE INDEX idx_tasks_project_parent ON tasks (org_id, project_id, parent_id);
CREATE INDEX idx_work_products_product ON work_products (org_id, product_id, item_id);

CREATE TABLE checklist_entries (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    item_id uuid NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    text text NOT NULL CHECK (char_length(btrim(text)) BETWEEN 1 AND 160),
    is_done boolean NOT NULL DEFAULT false,
    promoted_item_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, item_id, position),
    UNIQUE (org_id, promoted_item_id),
    FOREIGN KEY (org_id, item_id) REFERENCES tasks (org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, promoted_item_id) REFERENCES tasks (org_id, id)
);
CREATE INDEX idx_checklist_entries_item ON checklist_entries (org_id, item_id, position);

CREATE TABLE work_watchers (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    item_id uuid NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, item_id, user_id),
    FOREIGN KEY (org_id, item_id) REFERENCES tasks (org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, user_id) REFERENCES org_members (org_id, user_id)
);
CREATE INDEX idx_work_watchers_user ON work_watchers (org_id, user_id, item_id);

CREATE TABLE work_comments (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    item_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    reply_to_id uuid,
    body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 10000),
    attachment_ids uuid[] NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, item_id, id),
    FOREIGN KEY (org_id, item_id, reply_to_id) REFERENCES work_comments (org_id, item_id, id),
    FOREIGN KEY (org_id, item_id) REFERENCES tasks (org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, actor_id) REFERENCES org_members (org_id, user_id)
);
CREATE INDEX idx_work_comments_item ON work_comments (org_id, item_id, id);

CREATE TABLE work_history (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    item_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    event text NOT NULL CHECK (char_length(btrim(event)) BETWEEN 1 AND 80),
    version bigint NOT NULL CHECK (version > 0),
    reason text,
    comment_id uuid,
    payload jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload) = 'object'),
    dispatched_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (org_id, item_id, comment_id) REFERENCES work_comments (org_id, item_id, id),
    FOREIGN KEY (org_id, item_id) REFERENCES tasks (org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, actor_id) REFERENCES org_members (org_id, user_id)
);
CREATE INDEX idx_work_history_item ON work_history (org_id, item_id, id);

CREATE TABLE saved_work_views (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    owner_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    filters jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(filters) = 'object'),
    sort text NOT NULL DEFAULT 'dueOn',
    layout text NOT NULL DEFAULT 'list' CHECK (layout IN ('list', 'board', 'timeline', 'calendar', 'table')),
    group_by text CHECK (group_by IS NULL OR group_by IN ('none', 'category', 'status', 'priority', 'assignee', 'team', 'project', 'type', 'product')),
    columns text[] NOT NULL DEFAULT '{}',
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (org_id, owner_id) REFERENCES org_members (org_id, user_id)
);
CREATE INDEX idx_saved_work_views_owner ON saved_work_views (org_id, owner_id, id);

DO $$
DECLARE relation_name text;
BEGIN
    FOREACH relation_name IN ARRAY ARRAY['checklist_entries', 'work_watchers', 'work_comments',
        'work_history', 'saved_work_views'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation_name);
        EXECUTE format('CREATE POLICY work_org ON %I USING (org_id = nullif(current_setting(''achilles.work_org'',true),'''')::uuid)', relation_name);
    END LOOP;
END $$;
