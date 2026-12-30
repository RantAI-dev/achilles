-- Work v7 product catalog, discovery, immutable release snapshots, and outcomes.
-- Every table is org-scoped with composite FKs and forced RLS via achilles.work_org.

SET LOCAL lock_timeout = '5s';

CREATE TABLE product_areas (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    product_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
    is_default boolean NOT NULL DEFAULT false,
    is_archived boolean NOT NULL DEFAULT false,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    UNIQUE (org_id, product_id, id),
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_product_areas_name ON product_areas(org_id, product_id, lower(btrim(name))) WHERE NOT is_archived;
CREATE UNIQUE INDEX uq_product_areas_default ON product_areas(org_id, product_id) WHERE is_default AND NOT is_archived;
CREATE INDEX idx_product_areas_product ON product_areas(org_id, product_id, id);

CREATE TABLE features (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    product_id uuid NOT NULL,
    area_id uuid NOT NULL,
    parent_id uuid,
    owner_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
    stage text NOT NULL DEFAULT 'planned' CHECK (stage IN ('planned', 'beta', 'live', 'deprecated', 'retired')),
    stage_reason text NOT NULL DEFAULT '' CHECK (char_length(stage_reason) <= 1000),
    effective_on date,
    migration_message text NOT NULL DEFAULT '' CHECK (char_length(migration_message) <= 1000),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (parent_id IS DISTINCT FROM id),
    UNIQUE (org_id, id),
    UNIQUE (org_id, product_id, id),
    UNIQUE (org_id, product_id, area_id, id),
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, product_id, area_id) REFERENCES product_areas(org_id, product_id, id),
    FOREIGN KEY (org_id, product_id, area_id, parent_id) REFERENCES features(org_id, product_id, area_id, id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (org_id, owner_id) REFERENCES org_members(org_id, user_id)
);
CREATE UNIQUE INDEX uq_features_root_name ON features(org_id, product_id, area_id, lower(btrim(name))) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX uq_features_child_name ON features(org_id, product_id, area_id, parent_id, lower(btrim(name))) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_features_product_area ON features(org_id, product_id, area_id, id);
CREATE INDEX idx_features_parent ON features(org_id, parent_id, id);

-- Shared link table: item agent owns writes, catalog reads for attribution, retirement and releases.
CREATE TABLE work_features (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    item_id uuid NOT NULL,
    feature_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, item_id, feature_id),
    FOREIGN KEY (org_id, item_id) REFERENCES tasks(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, feature_id) REFERENCES features(org_id, id)
);
CREATE INDEX idx_work_features_feature ON work_features(org_id, feature_id, item_id);

CREATE TABLE feature_dependencies (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    source_feature_id uuid NOT NULL,
    target_feature_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (source_feature_id <> target_feature_id),
    UNIQUE (org_id, source_feature_id, target_feature_id),
    FOREIGN KEY (org_id, source_feature_id) REFERENCES features(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, target_feature_id) REFERENCES features(org_id, id)
);
CREATE INDEX idx_feature_dependencies_target ON feature_dependencies(org_id, target_feature_id, source_feature_id);

CREATE TABLE feature_documents (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    feature_id uuid NOT NULL,
    source_id uuid NOT NULL,
    revision text NOT NULL DEFAULT '' CHECK (char_length(revision) <= 120),
    title text NOT NULL DEFAULT '' CHECK (char_length(title) <= 200),
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, feature_id, source_id, revision),
    FOREIGN KEY (org_id, feature_id) REFERENCES features(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, source_id) REFERENCES workspace_assets(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, created_by) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_feature_documents_feature ON feature_documents(org_id, feature_id, id);
CREATE INDEX idx_feature_documents_source ON feature_documents(org_id, source_id, feature_id);

CREATE TABLE feature_decisions (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    feature_id uuid NOT NULL,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 4000),
    supersedes_id uuid,
    actor_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (supersedes_id IS DISTINCT FROM id),
    UNIQUE (org_id, id),
    UNIQUE (org_id, feature_id, id),
    FOREIGN KEY (org_id, feature_id) REFERENCES features(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, feature_id, supersedes_id) REFERENCES feature_decisions(org_id, feature_id, id),
    FOREIGN KEY (org_id, actor_id) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_feature_decisions_feature ON feature_decisions(org_id, feature_id, id);

CREATE TABLE product_releases (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    product_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    owner_id uuid NOT NULL,
    planned_on date,
    released_at timestamptz,
    notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 4000),
    status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'released')),
    corrects_release_id uuid,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (corrects_release_id IS DISTINCT FROM id),
    CHECK ((status = 'released') = (released_at IS NOT NULL)),
    UNIQUE (org_id, id),
    UNIQUE (org_id, product_id, id),
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, owner_id) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, product_id, corrects_release_id) REFERENCES product_releases(org_id, product_id, id)
);
CREATE UNIQUE INDEX uq_product_releases_name ON product_releases(org_id, product_id, lower(btrim(name)));
CREATE INDEX idx_product_releases_product_status ON product_releases(org_id, product_id, status, id);

CREATE TABLE release_items (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    release_id uuid NOT NULL,
    item_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, release_id, item_id),
    FOREIGN KEY (org_id, release_id) REFERENCES product_releases(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, item_id) REFERENCES tasks(org_id, id)
);
CREATE INDEX idx_release_items_item ON release_items(org_id, item_id, release_id);

CREATE TABLE release_reviews (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    release_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    release_version bigint NOT NULL CHECK (release_version > 0),
    token text NOT NULL CHECK (char_length(token) BETWEEN 1 AND 128),
    scope_hash text NOT NULL,
    blocker_count integer NOT NULL DEFAULT 0 CHECK (blocker_count >= 0),
    consumed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, token),
    FOREIGN KEY (org_id, release_id) REFERENCES product_releases(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, actor_id) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_release_reviews_release ON release_reviews(org_id, release_id, created_at DESC);

CREATE TABLE opportunities (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    product_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    problem text NOT NULL CHECK (char_length(btrim(problem)) BETWEEN 1 AND 2000),
    evidence_context text NOT NULL DEFAULT '' CHECK (char_length(evidence_context) <= 4000),
    source_summary text NOT NULL DEFAULT '' CHECK (char_length(source_summary) <= 500),
    priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
    horizon text NOT NULL DEFAULT 'next' CHECK (horizon IN ('now', 'next', 'later')),
    stage text NOT NULL DEFAULT 'discovery' CHECK (stage IN ('discovery', 'in_delivery', 'needs_relink', 'released', 'deferred', 'archived')),
    stage_reason text NOT NULL DEFAULT '' CHECK (char_length(stage_reason) <= 1000),
    rank integer NOT NULL DEFAULT 0,
    resolved_release_id uuid,
    source_release_id uuid,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    UNIQUE (org_id, product_id, id),
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, owner_id) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, product_id, resolved_release_id) REFERENCES product_releases(org_id, product_id, id),
    FOREIGN KEY (org_id, product_id, source_release_id) REFERENCES product_releases(org_id, product_id, id)
);
CREATE INDEX idx_opportunities_product ON opportunities(org_id, product_id, stage, rank, id);

CREATE TABLE opportunity_features (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    product_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    feature_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, opportunity_id, feature_id),
    FOREIGN KEY (org_id, product_id, opportunity_id) REFERENCES opportunities(org_id, product_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, product_id, feature_id) REFERENCES features(org_id, product_id, id)
);
CREATE INDEX idx_opportunity_features_feature ON opportunity_features(org_id, feature_id, opportunity_id);

CREATE TABLE opportunity_projects (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    opportunity_id uuid NOT NULL,
    project_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, opportunity_id, project_id),
    FOREIGN KEY (org_id, opportunity_id) REFERENCES opportunities(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id)
);
CREATE INDEX idx_opportunity_projects_project ON opportunity_projects(org_id, project_id, opportunity_id);

CREATE TABLE opportunity_required_items (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    opportunity_id uuid NOT NULL,
    item_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, opportunity_id, item_id),
    FOREIGN KEY (org_id, opportunity_id) REFERENCES opportunities(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, item_id) REFERENCES tasks(org_id, id)
);
CREATE INDEX idx_opportunity_required_items_item ON opportunity_required_items(org_id, item_id, opportunity_id);

CREATE TABLE opportunity_evidence (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    product_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    source_kind text NOT NULL CHECK (source_kind IN ('manual', 'chat', 'mail', 'meeting', 'doc', 'wiki', 'base', 'support')),
    source_id text NOT NULL CHECK (char_length(btrim(source_id)) BETWEEN 1 AND 128),
    source_module text,
    resource_type text,
    resource_id uuid,
    part_type text,
    part_id text,
    revision_id text,
    sender_label text NOT NULL DEFAULT '' CHECK (char_length(sender_label) <= 200),
    summary text NOT NULL CHECK (char_length(btrim(summary)) BETWEEN 1 AND 2000),
    actor_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((part_type IS NULL) = (part_id IS NULL)),
    UNIQUE (org_id, opportunity_id, source_kind, source_id),
    FOREIGN KEY (org_id, product_id, opportunity_id) REFERENCES opportunities(org_id, product_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, actor_id) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_opportunity_evidence_opp ON opportunity_evidence(org_id, opportunity_id, id);

-- Immutable release snapshots: frozen values survive renames, unlinks, and archiving.
CREATE TABLE release_snapshots (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    release_id uuid NOT NULL,
    product_id uuid NOT NULL,
    product_name text NOT NULL,
    release_name text NOT NULL,
    lead_id uuid NOT NULL,
    planned_on date,
    released_at timestamptz NOT NULL,
    notes text NOT NULL DEFAULT '',
    release_version bigint NOT NULL CHECK (release_version > 0),
    confirmed_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, release_id),
    FOREIGN KEY (org_id, release_id) REFERENCES product_releases(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, lead_id) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, confirmed_by) REFERENCES org_members(org_id, user_id)
);

CREATE TABLE release_snapshot_items (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    release_id uuid NOT NULL,
    item_id uuid NOT NULL,
    item_key text NOT NULL,
    item_title text NOT NULL,
    item_version bigint NOT NULL CHECK (item_version > 0),
    project_id uuid,
    project_name text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, release_id, item_id),
    FOREIGN KEY (org_id, release_id) REFERENCES release_snapshots(org_id, release_id) ON DELETE CASCADE
);
CREATE INDEX idx_release_snapshot_items_item ON release_snapshot_items(org_id, item_id, release_id);

CREATE TABLE release_snapshot_features (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    release_id uuid NOT NULL,
    feature_id uuid NOT NULL,
    feature_name text NOT NULL,
    feature_stage text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, release_id, feature_id),
    FOREIGN KEY (org_id, release_id) REFERENCES release_snapshots(org_id, release_id) ON DELETE CASCADE
);
CREATE INDEX idx_release_snapshot_features_feature ON release_snapshot_features(org_id, feature_id, release_id);

CREATE TABLE release_snapshot_decisions (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    release_id uuid NOT NULL,
    decision_id uuid NOT NULL,
    feature_id uuid NOT NULL,
    title text NOT NULL,
    reason text NOT NULL,
    actor_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, release_id, decision_id),
    FOREIGN KEY (org_id, release_id) REFERENCES release_snapshots(org_id, release_id) ON DELETE CASCADE
);

CREATE TABLE release_snapshot_opportunities (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    release_id uuid NOT NULL,
    opportunity_id uuid NOT NULL,
    problem text NOT NULL,
    was_resolved boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, release_id, opportunity_id),
    FOREIGN KEY (org_id, release_id) REFERENCES release_snapshots(org_id, release_id) ON DELETE CASCADE
);
CREATE INDEX idx_release_snapshot_opps_opp ON release_snapshot_opportunities(org_id, opportunity_id, release_id);

-- Goals, key results, initiatives, metrics, observations, and follow-ups.
CREATE TABLE goals (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
    description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
    period_label text NOT NULL CHECK (char_length(btrim(period_label)) BETWEEN 1 AND 60),
    starts_on date NOT NULL,
    ends_on date NOT NULL,
    owner_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'closed')),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (starts_on <= ends_on),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, owner_id) REFERENCES org_members(org_id, user_id)
);

CREATE TABLE key_results (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    goal_id uuid NOT NULL,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
    owner_id uuid NOT NULL,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, goal_id) REFERENCES goals(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, owner_id) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_key_results_goal ON key_results(org_id, goal_id, id);

CREATE TABLE goal_products (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    goal_id uuid NOT NULL,
    product_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, goal_id, product_id),
    FOREIGN KEY (org_id, goal_id) REFERENCES goals(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id) ON DELETE CASCADE
);

CREATE TABLE goal_projects (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    goal_id uuid NOT NULL,
    project_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, goal_id, project_id),
    FOREIGN KEY (org_id, goal_id) REFERENCES goals(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE
);

CREATE TABLE initiatives (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
    description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
    owner_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'active', 'completed', 'archived')),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, owner_id) REFERENCES org_members(org_id, user_id)
);

CREATE TABLE initiative_goals (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    initiative_id uuid NOT NULL,
    goal_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, initiative_id, goal_id),
    FOREIGN KEY (org_id, initiative_id) REFERENCES initiatives(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, goal_id) REFERENCES goals(org_id, id) ON DELETE CASCADE
);

CREATE TABLE initiative_products (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    initiative_id uuid NOT NULL,
    product_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, initiative_id, product_id),
    FOREIGN KEY (org_id, initiative_id) REFERENCES initiatives(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id) ON DELETE CASCADE
);

CREATE TABLE initiative_projects (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    initiative_id uuid NOT NULL,
    project_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, initiative_id, project_id),
    FOREIGN KEY (org_id, initiative_id) REFERENCES initiatives(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE
);

CREATE TABLE metrics (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 160),
    unit text NOT NULL CHECK (unit IN ('number', 'percent', 'proportion_percent', 'days', 'hours', 'currency', 'count')),
    direction text NOT NULL CHECK (direction IN ('higher_is_better', 'lower_is_better')),
    baseline double precision NOT NULL,
    target double precision NOT NULL,
    owner_id uuid NOT NULL,
    window_label text NOT NULL DEFAULT '' CHECK (char_length(window_label) <= 120),
    review_on date,
    source_kind text NOT NULL DEFAULT 'manual' CHECK (source_kind IN ('manual', 'base')),
    source_ref text CHECK (source_ref IS NULL OR char_length(source_ref) <= 200),
    feature_id uuid,
    project_id uuid,
    key_result_id uuid,
    release_id uuid,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (CASE WHEN feature_id IS NOT NULL THEN 1 ELSE 0 END) +
        (CASE WHEN project_id IS NOT NULL THEN 1 ELSE 0 END) +
        (CASE WHEN key_result_id IS NOT NULL THEN 1 ELSE 0 END) = 1
    ),
    CHECK (release_id IS NULL OR feature_id IS NOT NULL),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, owner_id) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, feature_id) REFERENCES features(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, key_result_id) REFERENCES key_results(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, release_id) REFERENCES product_releases(org_id, id)
);
CREATE INDEX idx_metrics_feature ON metrics(org_id, feature_id, id) WHERE feature_id IS NOT NULL;
CREATE INDEX idx_metrics_project ON metrics(org_id, project_id, id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_metrics_kr ON metrics(org_id, key_result_id, id) WHERE key_result_id IS NOT NULL;

CREATE TABLE metric_observations (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    metric_id uuid NOT NULL,
    value double precision NOT NULL,
    observed_on date NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    source_kind text NOT NULL DEFAULT 'manual' CHECK (source_kind IN ('manual', 'base')),
    source_ref text CHECK (source_ref IS NULL OR char_length(source_ref) <= 200),
    recorded_by uuid NOT NULL,
    learning text NOT NULL DEFAULT '' CHECK (char_length(learning) <= 4000),
    supersedes_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (supersedes_id IS DISTINCT FROM id),
    UNIQUE (org_id, id),
    UNIQUE (org_id, metric_id, id),
    FOREIGN KEY (org_id, metric_id) REFERENCES metrics(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, metric_id, supersedes_id) REFERENCES metric_observations(org_id, metric_id, id),
    FOREIGN KEY (org_id, recorded_by) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_metric_observations_latest ON metric_observations(org_id, metric_id, observed_on DESC, recorded_at DESC, id DESC);

CREATE TABLE observation_followups (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    observation_id uuid NOT NULL,
    target_kind text NOT NULL CHECK (target_kind IN ('opportunity', 'work_item')),
    destination_key text NOT NULL CHECK (char_length(btrim(destination_key)) BETWEEN 1 AND 128),
    product_id uuid,
    opportunity_id uuid,
    work_item_id uuid,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, observation_id, target_kind, destination_key),
    CHECK (
        (target_kind = 'opportunity' AND product_id IS NOT NULL AND opportunity_id IS NOT NULL AND work_item_id IS NULL)
        OR (target_kind = 'work_item' AND work_item_id IS NOT NULL AND opportunity_id IS NULL)
    ),
    FOREIGN KEY (org_id, observation_id) REFERENCES metric_observations(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, id),
    FOREIGN KEY (org_id, opportunity_id) REFERENCES opportunities(org_id, id),
    FOREIGN KEY (org_id, work_item_id) REFERENCES tasks(org_id, id),
    FOREIGN KEY (org_id, created_by) REFERENCES org_members(org_id, user_id)
);

-- Force tenant RLS across all catalog tables using the shared achilles.work_org setting.
DO $$
DECLARE relation_name text;
BEGIN
    FOREACH relation_name IN ARRAY ARRAY[
        'product_areas',
        'features',
        'work_features',
        'feature_dependencies',
        'feature_documents',
        'feature_decisions',
        'product_releases',
        'release_items',
        'release_reviews',
        'opportunities',
        'opportunity_features',
        'opportunity_projects',
        'opportunity_required_items',
        'opportunity_evidence',
        'release_snapshots',
        'release_snapshot_items',
        'release_snapshot_features',
        'release_snapshot_decisions',
        'release_snapshot_opportunities',
        'goals',
        'key_results',
        'goal_products',
        'goal_projects',
        'initiatives',
        'initiative_goals',
        'initiative_products',
        'initiative_projects',
        'metrics',
        'metric_observations',
        'observation_followups'
    ] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation_name);
        EXECUTE format(
            'CREATE POLICY work_org ON %I USING (org_id = nullif(current_setting(''achilles.work_org'', true), '''')::uuid)',
            relation_name
        );
    END LOOP;
END $$;
