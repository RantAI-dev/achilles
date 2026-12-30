-- Work v7 delivery: Requests/decisions/fulfillment, project controls, handovers, and sprints.
-- Every table is org-scoped with composite foreign keys and forced transaction-local RLS.

SET LOCAL lock_timeout = '5s';

CREATE TABLE work_requests (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    request_number text NOT NULL CHECK (char_length(btrim(request_number)) BETWEEN 1 AND 32),
    service_id text NOT NULL CHECK (service_id IN (
        'work_request', 'purchase_equipment', 'system_access', 'time_off', 'product_feedback'
    )),
    form_version integer NOT NULL DEFAULT 1 CHECK (form_version > 0),
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
    description text NOT NULL DEFAULT '',
    reporter_id uuid NOT NULL,
    project_id uuid,
    destination_team_id uuid,
    priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
    answers jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(answers) = 'object'),
    source_kind text CHECK (source_kind IS NULL OR source_kind IN ('work', 'chat', 'meeting', 'docs', 'mail', 'form')),
    source_id text CHECK (source_id IS NULL OR char_length(btrim(source_id)) BETWEEN 1 AND 160),
    decision_status text NOT NULL DEFAULT 'pending' CHECK (decision_status IN (
        'pending', 'approved', 'declined', 'changes_requested', 'duplicate'
    )),
    decision_reason text,
    reviewer_id uuid,
    fulfillment_mode text NOT NULL CHECK (fulfillment_mode IN ('none', 'work_item')),
    fulfillment_status text NOT NULL DEFAULT 'not_started' CHECK (fulfillment_status IN (
        'not_started', 'pending', 'in_progress', 'resolved', 'cancelled', 'halted'
    )),
    result_item_id uuid,
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (fulfillment_mode <> 'none' OR result_item_id IS NULL),
    UNIQUE (org_id, id),
    UNIQUE (org_id, request_number),
    FOREIGN KEY (org_id, reporter_id) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, reviewer_id) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id),
    FOREIGN KEY (org_id, destination_team_id) REFERENCES teams(org_id, id),
    FOREIGN KEY (org_id, result_item_id) REFERENCES tasks(org_id, id)
);
CREATE INDEX idx_work_requests_reporter ON work_requests(org_id, reporter_id, id);
CREATE INDEX idx_work_requests_project ON work_requests(org_id, project_id, id);
CREATE INDEX idx_work_requests_team ON work_requests(org_id, destination_team_id, id);
CREATE INDEX idx_work_requests_service ON work_requests(org_id, service_id, decision_status, id);

CREATE TABLE work_request_steps (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    request_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    approver_id uuid,
    team_id uuid,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'changes_requested')),
    decided_by uuid,
    decided_at timestamptz,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, request_id) REFERENCES work_requests(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, approver_id) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, team_id) REFERENCES teams(org_id, id),
    FOREIGN KEY (org_id, decided_by) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_work_request_steps_request ON work_request_steps(org_id, request_id, revision, id);
CREATE INDEX idx_work_request_steps_approver ON work_request_steps(org_id, approver_id, status);

CREATE TABLE work_request_fulfillments (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    request_id uuid NOT NULL,
    fulfillment_step_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'resolved', 'cancelled')),
    result_item_id uuid,
    fulfilled_by uuid,
    fulfilled_at timestamptz,
    resolved_by uuid,
    resolved_at timestamptz,
    note text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, request_id),
    UNIQUE (org_id, request_id, fulfillment_step_id),
    FOREIGN KEY (org_id, request_id) REFERENCES work_requests(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, result_item_id) REFERENCES tasks(org_id, id),
    FOREIGN KEY (org_id, fulfilled_by) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, resolved_by) REFERENCES org_members(org_id, user_id)
);

CREATE TABLE project_milestones (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
    owner_id uuid NOT NULL,
    target_on date NOT NULL,
    baseline_target_on date NOT NULL,
    is_required boolean NOT NULL DEFAULT true,
    status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'completed', 'missed')),
    completed_at timestamptz,
    notes text NOT NULL DEFAULT '',
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, owner_id) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_project_milestones_project ON project_milestones(org_id, project_id, target_on, id);

CREATE TABLE project_target_changes (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    baseline_target_on date NOT NULL,
    previous_target_on date,
    new_target_on date NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
    impacted_task_count integer NOT NULL DEFAULT 0 CHECK (impacted_task_count >= 0),
    impacted_milestone_count integer NOT NULL DEFAULT 0 CHECK (impacted_milestone_count >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, actor_id) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_project_target_changes_project ON project_target_changes(org_id, project_id, id);

CREATE TABLE project_budgets (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    budget_minor bigint NOT NULL CHECK (budget_minor >= 0),
    spent_minor bigint NOT NULL DEFAULT 0 CHECK (spent_minor >= 0),
    committed_minor bigint NOT NULL DEFAULT 0 CHECK (committed_minor >= 0),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    UNIQUE (org_id, project_id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE
);

CREATE TABLE project_budget_entries (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('set', 'payment')),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
    committed_delta_minor bigint NOT NULL DEFAULT 0,
    spent_delta_minor bigint NOT NULL DEFAULT 0,
    note text NOT NULL DEFAULT '',
    actor_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (org_id, project_id) REFERENCES project_budgets(org_id, project_id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, actor_id) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_project_budget_entries_project ON project_budget_entries(org_id, project_id, id);

CREATE TABLE project_budget_access (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    user_id uuid NOT NULL,
    can_manage boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, project_id, user_id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, user_id) REFERENCES org_members(org_id, user_id)
);

CREATE TABLE project_risks (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
    owner_id uuid NOT NULL,
    severity text NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
    mitigation text NOT NULL DEFAULT '',
    target_on date,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'mitigated', 'accepted', 'resolved')),
    resolution_note text NOT NULL DEFAULT '',
    resolved_by uuid,
    resolved_at timestamptz,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, owner_id) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, resolved_by) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_project_risks_project ON project_risks(org_id, project_id, status, id);

CREATE TABLE project_handovers (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    submitted_by uuid NOT NULL,
    recipient_id uuid NOT NULL,
    summary text NOT NULL CHECK (char_length(btrim(summary)) BETWEEN 1 AND 1000),
    proof text NOT NULL CHECK (char_length(btrim(proof)) BETWEEN 1 AND 2000),
    risk_acceptance_note text,
    review_on date,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'returned')),
    decided_by uuid,
    decided_at timestamptz,
    decision_note text,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (submitted_by <> recipient_id),
    UNIQUE (org_id, id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, submitted_by) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, recipient_id) REFERENCES org_members(org_id, user_id),
    FOREIGN KEY (org_id, decided_by) REFERENCES org_members(org_id, user_id)
);
CREATE UNIQUE INDEX uq_project_handovers_pending ON project_handovers(org_id, project_id) WHERE status = 'pending';
CREATE INDEX idx_project_handovers_project ON project_handovers(org_id, project_id, id);

CREATE TABLE project_lifecycle_states (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    archived_from_state text CHECK (archived_from_state IS NULL OR archived_from_state IN ('active', 'closed')),
    last_reason text,
    last_actor_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, project_id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, last_actor_id) REFERENCES org_members(org_id, user_id)
);

CREATE TABLE work_sprints (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    goal text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'active', 'finished')),
    starts_on date NOT NULL,
    ends_on date NOT NULL,
    started_at timestamptz,
    finished_at timestamptz,
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (starts_on <= ends_on),
    UNIQUE (org_id, id),
    UNIQUE (org_id, project_id, id),
    FOREIGN KEY (org_id, project_id) REFERENCES task_projects(org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_work_sprints_active_project ON work_sprints(org_id, project_id) WHERE status = 'active';
CREATE INDEX idx_work_sprints_project ON work_sprints(org_id, project_id, id);

CREATE TABLE work_sprint_items (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id uuid NOT NULL,
    sprint_id uuid NOT NULL,
    item_id uuid NOT NULL,
    added_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, item_id),
    FOREIGN KEY (org_id, project_id, sprint_id) REFERENCES work_sprints(org_id, project_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, project_id, item_id) REFERENCES tasks(org_id, project_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, added_by) REFERENCES org_members(org_id, user_id)
);
CREATE INDEX idx_work_sprint_items_sprint ON work_sprint_items(org_id, sprint_id, item_id);

CREATE TABLE work_sprint_snapshots (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    sprint_id uuid NOT NULL,
    phase text NOT NULL CHECK (phase IN ('start', 'finish')),
    item_id uuid NOT NULL,
    item_key text NOT NULL,
    item_category text NOT NULL,
    carried_to_sprint_id uuid,
    completed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, sprint_id, phase, item_id),
    FOREIGN KEY (org_id, sprint_id) REFERENCES work_sprints(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, item_id) REFERENCES tasks(org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, carried_to_sprint_id) REFERENCES work_sprints(org_id, id)
);
CREATE INDEX idx_work_sprint_snapshots_sprint ON work_sprint_snapshots(org_id, sprint_id, phase, item_id);

-- Enforce transaction-local organization RLS across all delivery tables.
DO $$
DECLARE relation_name text;
BEGIN
    FOREACH relation_name IN ARRAY ARRAY[
        'work_requests',
        'work_request_steps',
        'work_request_fulfillments',
        'project_milestones',
        'project_target_changes',
        'project_budgets',
        'project_budget_entries',
        'project_budget_access',
        'project_risks',
        'project_handovers',
        'project_lifecycle_states',
        'work_sprints',
        'work_sprint_items',
        'work_sprint_snapshots'
    ] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation_name);
        EXECUTE format(
            'CREATE POLICY work_org ON %I USING (org_id = nullif(current_setting(''achilles.work_org'', true), '''')::uuid)',
            relation_name
        );
    END LOOP;
END $$;
