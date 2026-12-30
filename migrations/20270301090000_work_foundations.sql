-- Team membership stays in People. Participation links never grant visibility.
SET LOCAL lock_timeout = '5s';

CREATE TABLE task_projects (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    key text NOT NULL CHECK (key ~ '^[A-Z][A-Z0-9]{1,11}$' AND key NOT IN ('WRK','TRI')),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    description text NOT NULL DEFAULT '',
    color text NOT NULL DEFAULT '#2563eb',
    visibility text NOT NULL CHECK (visibility IN ('company','team','private')),
    lead_id uuid NOT NULL,
    owner_team_id uuid,
    state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','closed','archived')),
    target_on date,
    baseline_target_on date,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id,id), UNIQUE (org_id,key),
    FOREIGN KEY (org_id,lead_id) REFERENCES org_members(org_id,user_id),
    FOREIGN KEY (org_id,owner_team_id) REFERENCES teams(org_id,id)
);

CREATE TABLE task_project_members (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id,project_id,user_id),
    FOREIGN KEY (org_id,project_id) REFERENCES task_projects(org_id,id) ON DELETE CASCADE,
    FOREIGN KEY (org_id,user_id) REFERENCES org_members(org_id,user_id)
);

CREATE TABLE products (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    owner_id uuid NOT NULL,
    visibility text NOT NULL DEFAULT 'company' CHECK (visibility IN ('company','private')),
    vision text NOT NULL DEFAULT '',
    audience text NOT NULL DEFAULT '',
    is_archived boolean NOT NULL DEFAULT false,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id,id),
    FOREIGN KEY (org_id,owner_id) REFERENCES org_members(org_id,user_id)
);
CREATE UNIQUE INDEX uq_products_org_name ON products(org_id,lower(btrim(name))) WHERE NOT is_archived;

CREATE TABLE product_members (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    product_id uuid NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id,product_id,user_id),
    FOREIGN KEY (org_id,product_id) REFERENCES products(org_id,id) ON DELETE CASCADE,
    FOREIGN KEY (org_id,user_id) REFERENCES org_members(org_id,user_id)
);

CREATE TABLE project_products (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    product_id uuid NOT NULL,
    project_id uuid NOT NULL,
    mode text NOT NULL CHECK (mode IN ('all','selected')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id,project_id,product_id),
    FOREIGN KEY (org_id,product_id) REFERENCES products(org_id,id) ON DELETE CASCADE,
    FOREIGN KEY (org_id,project_id) REFERENCES task_projects(org_id,id) ON DELETE CASCADE
);
CREATE INDEX idx_project_products_product ON project_products(org_id,product_id,project_id);

CREATE TABLE work_key_counters (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    prefix text NOT NULL,
    last_number bigint NOT NULL CHECK (last_number > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(org_id,prefix)
);

CREATE TABLE tasks (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    key text NOT NULL,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
    description text NOT NULL DEFAULT '',
    acceptance text NOT NULL DEFAULT '',
    type_key text NOT NULL CHECK (char_length(type_key) BETWEEN 1 AND 60),
    category text NOT NULL DEFAULT 'todo' CHECK (category IN ('triage','backlog','todo','in_progress','in_review','done','declined')),
    priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
    parent_id uuid,
    project_id uuid,
    team_id uuid,
    assignee_id uuid NOT NULL,
    reporter_id uuid NOT NULL,
    start_on date,
    due_on date,
    publish_on date,
    field_values jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(field_values)='object'),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (start_on <= due_on),
    CHECK (parent_id IS DISTINCT FROM id AND (type_key <> 'epic' OR parent_id IS NULL)),
    UNIQUE (org_id,id), UNIQUE (org_id,key), UNIQUE (org_id,project_id,id),
    FOREIGN KEY (org_id,project_id) REFERENCES task_projects(org_id,id),
    FOREIGN KEY (org_id,team_id) REFERENCES teams(org_id,id),
    FOREIGN KEY (org_id,parent_id) REFERENCES tasks(org_id,id),
    FOREIGN KEY (org_id,assignee_id) REFERENCES org_members(org_id,user_id),
    FOREIGN KEY (org_id,reporter_id) REFERENCES org_members(org_id,user_id)
);
CREATE INDEX idx_tasks_parent ON tasks(org_id,parent_id);
CREATE INDEX idx_tasks_owner ON tasks(org_id,assignee_id,due_on,id);
CREATE INDEX idx_tasks_team ON tasks(org_id,team_id,id);

CREATE TABLE project_product_items (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    product_id uuid NOT NULL,
    item_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id,project_id,product_id,item_id),
    FOREIGN KEY (org_id,project_id,product_id) REFERENCES project_products(org_id,project_id,product_id) ON DELETE CASCADE,
    FOREIGN KEY (org_id,project_id,item_id) REFERENCES tasks(org_id,project_id,id) ON DELETE CASCADE
);

CREATE TABLE work_products (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    item_id uuid NOT NULL,
    product_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id,item_id,product_id),
    FOREIGN KEY (org_id,item_id) REFERENCES tasks(org_id,id) ON DELETE CASCADE,
    FOREIGN KEY (org_id,product_id) REFERENCES products(org_id,id)
);

CREATE TABLE work_relations (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    source_id uuid NOT NULL,
    target_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('requires','related','duplicate_of')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(org_id,source_id,target_id,kind),
    CHECK (source_id <> target_id AND (kind <> 'related' OR source_id < target_id)),
    FOREIGN KEY (org_id,source_id) REFERENCES tasks(org_id,id) ON DELETE CASCADE,
    FOREIGN KEY (org_id,target_id) REFERENCES tasks(org_id,id)
);
CREATE UNIQUE INDEX uq_work_relations_duplicate ON work_relations(org_id,source_id) WHERE kind='duplicate_of';
CREATE INDEX idx_work_relations_target ON work_relations(org_id,target_id);

CREATE TABLE work_command_receipts (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    actor_id uuid NOT NULL,
    route text NOT NULL,
    request_key text NOT NULL CHECK (char_length(request_key) BETWEEN 1 AND 128),
    request_hash text NOT NULL,
    response jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(org_id,actor_id,route,request_key),
    FOREIGN KEY (org_id,actor_id) REFERENCES org_members(org_id,user_id)
);

-- Resolve scope from the authenticated session in a transaction-local setting.
DO $$
DECLARE relation_name text;
BEGIN
    FOREACH relation_name IN ARRAY ARRAY['task_projects','task_project_members','products','product_members',
        'project_products','work_key_counters','tasks','project_product_items','work_products','work_relations',
        'work_command_receipts'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',relation_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',relation_name);
        EXECUTE format('CREATE POLICY work_org ON %I USING (org_id = nullif(current_setting(''achilles.work_org'',true),'''')::uuid)',relation_name);
    END LOOP;
END $$;
