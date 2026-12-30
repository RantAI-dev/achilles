-- Work v7 connected resources: resource references, captures, and context document links.
-- No copied source text is stored here; source modules resolve titles and ACLs on read.
-- Every table is org-scoped with composite foreign keys and forced transaction-local RLS.

SET LOCAL lock_timeout = '5s';

CREATE TABLE work_resource_links (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    item_id uuid NOT NULL,
    relation text NOT NULL CHECK (relation IN ('origin', 'reference')),
    source_module text NOT NULL CHECK (source_module IN (
        'workspace', 'chat', 'meetings', 'calendar', 'mail', 'base'
    )),
    resource_type text NOT NULL CHECK (char_length(btrim(resource_type)) BETWEEN 1 AND 60),
    resource_id text NOT NULL CHECK (char_length(btrim(resource_id)) BETWEEN 1 AND 160),
    part_type text CHECK (part_type IS NULL OR char_length(btrim(part_type)) BETWEEN 1 AND 60),
    part_id text CHECK (part_id IS NULL OR char_length(btrim(part_id)) BETWEEN 1 AND 160),
    revision_id text CHECK (revision_id IS NULL OR char_length(btrim(revision_id)) BETWEEN 1 AND 120),
    created_by uuid NOT NULL,
    removed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((part_type IS NULL) = (part_id IS NULL)),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, item_id) REFERENCES tasks (org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, created_by) REFERENCES org_members (org_id, user_id)
);

CREATE UNIQUE INDEX uq_work_resource_links_active
    ON work_resource_links (
        org_id,
        item_id,
        source_module,
        resource_type,
        resource_id,
        COALESCE(part_type, ''),
        COALESCE(part_id, ''),
        COALESCE(revision_id, '')
    )
    WHERE removed_at IS NULL;
CREATE UNIQUE INDEX uq_work_resource_links_origin
    ON work_resource_links (org_id, item_id)
    WHERE relation = 'origin' AND removed_at IS NULL;
CREATE INDEX idx_work_resource_links_item
    ON work_resource_links (org_id, item_id, id)
    WHERE removed_at IS NULL;
CREATE INDEX idx_work_resource_links_source
    ON work_resource_links (org_id, source_module, resource_type, resource_id, part_type, part_id, item_id)
    WHERE removed_at IS NULL;

CREATE TABLE work_captures (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    capture_id uuid NOT NULL,
    source_module text NOT NULL CHECK (source_module IN (
        'workspace', 'chat', 'meetings', 'calendar', 'mail', 'base'
    )),
    resource_type text NOT NULL CHECK (char_length(btrim(resource_type)) BETWEEN 1 AND 60),
    resource_id text NOT NULL CHECK (char_length(btrim(resource_id)) BETWEEN 1 AND 160),
    part_type text CHECK (part_type IS NULL OR char_length(btrim(part_type)) BETWEEN 1 AND 60),
    part_id text CHECK (part_id IS NULL OR char_length(btrim(part_id)) BETWEEN 1 AND 160),
    revision_id text CHECK (revision_id IS NULL OR char_length(btrim(revision_id)) BETWEEN 1 AND 120),
    target_kind text NOT NULL CHECK (target_kind IN ('work_item', 'request')),
    target_id uuid NOT NULL,
    source_action_id text CHECK (source_action_id IS NULL OR char_length(btrim(source_action_id)) BETWEEN 1 AND 160),
    status text NOT NULL DEFAULT 'committed' CHECK (status IN ('committed')),
    requested_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((part_type IS NULL) = (part_id IS NULL)),
    UNIQUE (org_id, id),
    UNIQUE (org_id, capture_id),
    FOREIGN KEY (org_id, requested_by) REFERENCES org_members (org_id, user_id)
);
CREATE INDEX idx_work_captures_meeting_action
    ON work_captures (org_id, resource_id, part_id)
    WHERE source_module = 'meetings'
      AND resource_type = 'meeting'
      AND part_type = 'action_item'
      AND part_id IS NOT NULL;
CREATE INDEX idx_work_captures_target ON work_captures (org_id, target_kind, target_id);

CREATE TABLE work_context_documents (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    context_kind text NOT NULL CHECK (context_kind IN ('product', 'project', 'feature')),
    context_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    revision_id text NOT NULL DEFAULT '' CHECK (char_length(btrim(revision_id)) <= 120),
    pinned boolean NOT NULL DEFAULT false,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    UNIQUE (org_id, context_kind, context_id, asset_id, revision_id),
    FOREIGN KEY (org_id, asset_id) REFERENCES workspace_assets (org_id, id),
    FOREIGN KEY (org_id, created_by) REFERENCES org_members (org_id, user_id)
);
CREATE INDEX idx_work_context_documents_context
    ON work_context_documents (org_id, context_kind, context_id, pinned DESC, id);
CREATE INDEX idx_work_context_documents_asset
    ON work_context_documents (org_id, asset_id, context_kind, context_id);

DO $$
DECLARE relation_name text;
BEGIN
    FOREACH relation_name IN ARRAY ARRAY[
        'work_resource_links',
        'work_captures',
        'work_context_documents'
    ] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation_name);
        EXECUTE format(
            'CREATE POLICY work_org ON %I USING (org_id = nullif(current_setting(''achilles.work_org'', true), '''')::uuid)',
            relation_name
        );
    END LOOP;
END $$;
