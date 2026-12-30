use achilles_auth::OrgRole;
use sqlx::{AssertSqlSafe, PgConnection};
use uuid::Uuid;

use super::common::Env;

const WORK_TABLES: &[&str] = &[
    "checklist_entries",
    "feature_decisions",
    "feature_dependencies",
    "feature_documents",
    "features",
    "goal_products",
    "goal_projects",
    "goals",
    "initiative_goals",
    "initiative_products",
    "initiative_projects",
    "initiatives",
    "key_results",
    "metric_observations",
    "metrics",
    "observation_followups",
    "opportunities",
    "opportunity_evidence",
    "opportunity_features",
    "opportunity_projects",
    "opportunity_required_items",
    "product_areas",
    "product_members",
    "product_releases",
    "products",
    "project_budget_access",
    "project_budget_entries",
    "project_budgets",
    "project_handovers",
    "project_lifecycle_states",
    "project_milestones",
    "project_product_items",
    "project_products",
    "project_risks",
    "project_target_changes",
    "release_items",
    "release_reviews",
    "release_snapshot_decisions",
    "release_snapshot_features",
    "release_snapshot_items",
    "release_snapshot_opportunities",
    "release_snapshots",
    "saved_work_views",
    "task_project_members",
    "task_projects",
    "tasks",
    "work_approval_links",
    "work_calendar_sources",
    "work_captures",
    "work_command_receipts",
    "work_comments",
    "work_context_documents",
    "work_contributors",
    "work_features",
    "work_history",
    "work_item_images",
    "work_key_counters",
    "work_products",
    "work_relations",
    "work_request_fulfillments",
    "work_request_steps",
    "work_requests",
    "work_resource_links",
    "work_roster_history",
    "work_sprint_items",
    "work_sprint_snapshots",
    "work_sprints",
    "work_team_links",
    "work_team_participants",
    "work_team_pins",
    "work_team_settings",
    "work_time_blocks",
    "work_watchers",
];

async fn set_work_org(conn: &mut PgConnection, org_id: Uuid) {
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(org_id.to_string())
        .execute(conn)
        .await
        .unwrap();
}

async fn count_rows(conn: &mut PgConnection, table: &str, org_id: Uuid) -> i64 {
    let sql = format!("SELECT count(*) FROM {table} WHERE org_id = $1");
    sqlx::query_scalar(AssertSqlSafe(sql))
        .bind(org_id)
        .fetch_one(conn)
        .await
        .unwrap()
}

async fn seed_all_work_tables(conn: &mut PgConnection, org_id: Uuid, owner: Uuid, member: Uuid) {
    let (team, space, asset, proj, prod) = (
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
    );
    let (area, feat1, feat2, item1, item2) = (
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
    );
    let (comment, decision, rel, opp, goal) = (
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
    );
    let (kr, init, metric, obs, tlink) = (
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
    );
    let (contrib, req, step, sprint, ev) = (
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
    );
    let hash64 = "a".repeat(64);
    let blob = Uuid::now_v7();

    let sql = format!(
        "SELECT set_config('achilles.work_org', '{org_id}', true);
         INSERT INTO teams (id, org_id, handle, name, lead_id) VALUES ('{team}', '{org_id}', 'core', 'Core', '{owner}');
         INSERT INTO workspace_spaces (id, org_id, name, visibility, default_access, icon, created_by) VALUES ('{space}', '{org_id}', 'Main', 'company', 'view', 'layers', '{owner}');
         INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id) VALUES ('{asset}', '{org_id}', 'doc', 'Spec', '{owner}', '{space}');

         INSERT INTO task_projects (id, org_id, key, name, visibility, lead_id, owner_team_id) VALUES ('{proj}', '{org_id}', 'PRJ', 'Project', 'company', '{owner}', '{team}');
         INSERT INTO task_project_members (id, org_id, project_id, user_id) VALUES (gen_random_uuid(), '{org_id}', '{proj}', '{member}');
         INSERT INTO products (id, org_id, name, owner_id, visibility) VALUES ('{prod}', '{org_id}', 'Core Product', '{owner}', 'company');
         INSERT INTO product_members (id, org_id, product_id, user_id) VALUES (gen_random_uuid(), '{org_id}', '{prod}', '{member}');
         INSERT INTO project_products (id, org_id, product_id, project_id, mode) VALUES (gen_random_uuid(), '{org_id}', '{prod}', '{proj}', 'selected');
         INSERT INTO work_key_counters (id, org_id, prefix, last_number) VALUES (gen_random_uuid(), '{org_id}', 'PRJ', 2);
         INSERT INTO tasks (id, org_id, key, title, type_key, project_id, team_id, assignee_id, reporter_id) VALUES
             ('{item1}', '{org_id}', 'PRJ-1', 'Item One', 'task', '{proj}', '{team}', '{member}', '{owner}'),
             ('{item2}', '{org_id}', 'PRJ-2', 'Item Two', 'task', '{proj}', '{team}', '{member}', '{owner}');
         INSERT INTO project_product_items (id, org_id, project_id, product_id, item_id) VALUES (gen_random_uuid(), '{org_id}', '{proj}', '{prod}', '{item1}');
         INSERT INTO work_products (id, org_id, item_id, product_id) VALUES (gen_random_uuid(), '{org_id}', '{item1}', '{prod}');
         INSERT INTO work_relations (id, org_id, source_id, target_id, kind) VALUES (gen_random_uuid(), '{org_id}', '{item1}', '{item2}', 'requires');
         INSERT INTO work_command_receipts (id, org_id, actor_id, route, request_key, request_hash, response) VALUES (gen_random_uuid(), '{org_id}', '{owner}', '/projects', gen_random_uuid(), 'hash', '{{}}'::jsonb);

         INSERT INTO checklist_entries (id, org_id, item_id, position, text) VALUES (gen_random_uuid(), '{org_id}', '{item1}', 0, 'Step');
         INSERT INTO work_watchers (id, org_id, item_id, user_id) VALUES (gen_random_uuid(), '{org_id}', '{item1}', '{member}');
         INSERT INTO work_comments (id, org_id, item_id, actor_id, body) VALUES ('{comment}', '{org_id}', '{item1}', '{member}', 'Hello');
         INSERT INTO work_history (id, org_id, item_id, actor_id, event, version, comment_id) VALUES (gen_random_uuid(), '{org_id}', '{item1}', '{member}', 'commented', 1, '{comment}');
         INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, expires_at, uploaded_at) VALUES ('{blob}', '{org_id}', decode('{hash64}', 'hex'), 4, 'image/png', 'a.png', '{owner}', 'ready', 'blobs/{org_id}/{blob}/1', now() + interval '1 day', now());
         INSERT INTO work_item_images (org_id, item_id, blob_id, width, height, added_by) VALUES ('{org_id}', '{item1}', '{blob}', 10, 10, '{owner}');
         INSERT INTO saved_work_views (id, org_id, owner_id, name) VALUES (gen_random_uuid(), '{org_id}', '{owner}', 'V');

         INSERT INTO product_areas (id, org_id, product_id, name, is_default) VALUES ('{area}', '{org_id}', '{prod}', 'General', true);
         INSERT INTO features (id, org_id, product_id, area_id, owner_id, name) VALUES
             ('{feat1}', '{org_id}', '{prod}', '{area}', '{owner}', 'Feat One'),
             ('{feat2}', '{org_id}', '{prod}', '{area}', '{owner}', 'Feat Two');
         INSERT INTO work_features (id, org_id, item_id, feature_id) VALUES (gen_random_uuid(), '{org_id}', '{item1}', '{feat1}');
         INSERT INTO feature_dependencies (id, org_id, source_feature_id, target_feature_id) VALUES (gen_random_uuid(), '{org_id}', '{feat1}', '{feat2}');
         INSERT INTO feature_documents (id, org_id, feature_id, source_id, title, created_by) VALUES (gen_random_uuid(), '{org_id}', '{feat1}', '{asset}', 'Spec', '{owner}');
         INSERT INTO feature_decisions (id, org_id, feature_id, title, reason, actor_id) VALUES ('{decision}', '{org_id}', '{feat1}', 'Decision', 'Because', '{owner}');
         INSERT INTO product_releases (id, org_id, product_id, name, owner_id, status, released_at) VALUES ('{rel}', '{org_id}', '{prod}', 'v1', '{owner}', 'released', now());
         INSERT INTO release_items (id, org_id, release_id, item_id) VALUES (gen_random_uuid(), '{org_id}', '{rel}', '{item1}');
         INSERT INTO release_reviews (id, org_id, release_id, actor_id, release_version, token, scope_hash) VALUES (gen_random_uuid(), '{org_id}', '{rel}', '{owner}', 1, 'tok-1', 'hash');
         INSERT INTO opportunities (id, org_id, product_id, owner_id, problem) VALUES ('{opp}', '{org_id}', '{prod}', '{owner}', 'Problem');
         INSERT INTO opportunity_features (id, org_id, product_id, opportunity_id, feature_id) VALUES (gen_random_uuid(), '{org_id}', '{prod}', '{opp}', '{feat1}');
         INSERT INTO opportunity_projects (id, org_id, opportunity_id, project_id) VALUES (gen_random_uuid(), '{org_id}', '{opp}', '{proj}');
         INSERT INTO opportunity_required_items (id, org_id, opportunity_id, item_id) VALUES (gen_random_uuid(), '{org_id}', '{opp}', '{item1}');
         INSERT INTO opportunity_evidence (id, org_id, product_id, opportunity_id, source_kind, source_id, summary, actor_id) VALUES (gen_random_uuid(), '{org_id}', '{prod}', '{opp}', 'manual', 'ev-1', 'Evidence', '{owner}');
         INSERT INTO release_snapshots (id, org_id, release_id, product_id, product_name, release_name, lead_id, released_at, release_version, confirmed_by) VALUES (gen_random_uuid(), '{org_id}', '{rel}', '{prod}', 'Core Product', 'v1', '{owner}', now(), 1, '{owner}');
         INSERT INTO release_snapshot_items (id, org_id, release_id, item_id, item_key, item_title, item_version) VALUES (gen_random_uuid(), '{org_id}', '{rel}', '{item1}', 'PRJ-1', 'Item One', 1);
         INSERT INTO release_snapshot_features (id, org_id, release_id, feature_id, feature_name, feature_stage) VALUES (gen_random_uuid(), '{org_id}', '{rel}', '{feat1}', 'Feat One', 'planned');
         INSERT INTO release_snapshot_decisions (id, org_id, release_id, decision_id, feature_id, title, reason, actor_id) VALUES (gen_random_uuid(), '{org_id}', '{rel}', '{decision}', '{feat1}', 'Decision', 'Because', '{owner}');
         INSERT INTO release_snapshot_opportunities (id, org_id, release_id, opportunity_id, problem) VALUES (gen_random_uuid(), '{org_id}', '{rel}', '{opp}', 'Problem');
         INSERT INTO goals (id, org_id, title, period_label, starts_on, ends_on, owner_id) VALUES ('{goal}', '{org_id}', 'Goal', 'Q1', '2026-01-01', '2026-03-31', '{owner}');
         INSERT INTO key_results (id, org_id, goal_id, title, owner_id) VALUES ('{kr}', '{org_id}', '{goal}', 'KR', '{owner}');
         INSERT INTO goal_products (id, org_id, goal_id, product_id) VALUES (gen_random_uuid(), '{org_id}', '{goal}', '{prod}');
         INSERT INTO goal_projects (id, org_id, goal_id, project_id) VALUES (gen_random_uuid(), '{org_id}', '{goal}', '{proj}');
         INSERT INTO initiatives (id, org_id, title, owner_id) VALUES ('{init}', '{org_id}', 'Init', '{owner}');
         INSERT INTO initiative_goals (id, org_id, initiative_id, goal_id) VALUES (gen_random_uuid(), '{org_id}', '{init}', '{goal}');
         INSERT INTO initiative_products (id, org_id, initiative_id, product_id) VALUES (gen_random_uuid(), '{org_id}', '{init}', '{prod}');
         INSERT INTO initiative_projects (id, org_id, initiative_id, project_id) VALUES (gen_random_uuid(), '{org_id}', '{init}', '{proj}');
         INSERT INTO metrics (id, org_id, name, unit, direction, baseline, target, owner_id, key_result_id) VALUES ('{metric}', '{org_id}', 'Latency', 'number', 'lower_is_better', 100, 50, '{owner}', '{kr}');
         INSERT INTO metric_observations (id, org_id, metric_id, value, observed_on, recorded_by) VALUES ('{obs}', '{org_id}', '{metric}', 80, '2026-02-01', '{owner}');
         INSERT INTO observation_followups (id, org_id, observation_id, target_kind, destination_key, work_item_id, created_by) VALUES (gen_random_uuid(), '{org_id}', '{obs}', 'work_item', 'dest-1', '{item1}', '{owner}');

         INSERT INTO work_team_links (id, org_id, project_id, team_id, responsibility, contact_id) VALUES ('{tlink}', '{org_id}', '{proj}', '{team}', 'Delivery', '{member}');
         INSERT INTO work_team_participants (id, org_id, link_id, user_id, role_label) VALUES (gen_random_uuid(), '{org_id}', '{tlink}', '{member}', 'Lead');
         INSERT INTO work_contributors (id, org_id, project_id, user_id, role_label) VALUES ('{contrib}', '{org_id}', '{proj}', '{owner}', 'Advisor');
         INSERT INTO work_team_settings (id, org_id, team_id, template, default_view, default_type_id, stages) VALUES (gen_random_uuid(), '{org_id}', '{team}', 'standard', 'list', 'task', '{{}}'::jsonb);
         INSERT INTO work_team_pins (id, org_id, team_id, user_id) VALUES (gen_random_uuid(), '{org_id}', '{team}', '{owner}');
         INSERT INTO work_roster_history (id, org_id, actor_id, link_id, version, snapshot) VALUES (gen_random_uuid(), '{org_id}', '{owner}', '{tlink}', 1, '{{}}'::jsonb);

         INSERT INTO work_requests (id, org_id, request_number, service_id, title, reporter_id, project_id, destination_team_id, fulfillment_mode) VALUES ('{req}', '{org_id}', 'REQ-1', 'work_request', 'Need help', '{member}', '{proj}', '{team}', 'work_item');
         INSERT INTO work_request_steps (id, org_id, request_id, revision, name, approver_id, team_id) VALUES ('{step}', '{org_id}', '{req}', 1, 'Review', '{owner}', '{team}');
         INSERT INTO work_request_fulfillments (id, org_id, request_id, fulfillment_step_id, result_item_id) VALUES (gen_random_uuid(), '{org_id}', '{req}', '{step}', '{item1}');
         INSERT INTO project_milestones (id, org_id, project_id, title, owner_id, target_on, baseline_target_on) VALUES (gen_random_uuid(), '{org_id}', '{proj}', 'M1', '{owner}', '2026-06-01', '2026-06-01');
         INSERT INTO project_target_changes (id, org_id, project_id, actor_id, baseline_target_on, new_target_on, reason) VALUES (gen_random_uuid(), '{org_id}', '{proj}', '{owner}', '2026-06-01', '2026-06-15', 'Adjusted');
         INSERT INTO project_budgets (id, org_id, project_id, currency, budget_minor) VALUES (gen_random_uuid(), '{org_id}', '{proj}', 'USD', 10000);
         INSERT INTO project_budget_entries (id, org_id, project_id, kind, currency, amount_minor, actor_id) VALUES (gen_random_uuid(), '{org_id}', '{proj}', 'set', 'USD', 10000, '{owner}');
         INSERT INTO project_budget_access (id, org_id, project_id, user_id, can_manage) VALUES (gen_random_uuid(), '{org_id}', '{proj}', '{owner}', true);
         INSERT INTO project_risks (id, org_id, project_id, title, owner_id, severity) VALUES (gen_random_uuid(), '{org_id}', '{proj}', 'Risk', '{owner}', 'low');
         INSERT INTO project_handovers (id, org_id, project_id, submitted_by, recipient_id, summary, proof) VALUES (gen_random_uuid(), '{org_id}', '{proj}', '{owner}', '{member}', 'Summary', 'Proof');
         INSERT INTO project_lifecycle_states (id, org_id, project_id, last_actor_id) VALUES (gen_random_uuid(), '{org_id}', '{proj}', '{owner}');
         INSERT INTO work_sprints (id, org_id, project_id, name, starts_on, ends_on) VALUES ('{sprint}', '{org_id}', '{proj}', 'Sprint 1', '2026-01-01', '2026-01-14');
         INSERT INTO work_sprint_items (id, org_id, project_id, sprint_id, item_id, added_by) VALUES (gen_random_uuid(), '{org_id}', '{proj}', '{sprint}', '{item1}', '{owner}');
         INSERT INTO work_sprint_snapshots (id, org_id, sprint_id, phase, item_id, item_key, item_category) VALUES (gen_random_uuid(), '{org_id}', '{sprint}', 'start', '{item1}', 'PRJ-1', 'todo');

         INSERT INTO work_resource_links (id, org_id, item_id, relation, source_module, resource_type, resource_id, created_by) VALUES (gen_random_uuid(), '{org_id}', '{item1}', 'reference', 'workspace', 'doc', '{asset}', '{owner}');
         INSERT INTO work_captures (id, org_id, capture_id, source_module, resource_type, resource_id, target_kind, target_id, requested_by) VALUES (gen_random_uuid(), '{org_id}', gen_random_uuid(), 'workspace', 'doc', '{asset}', 'work_item', '{item1}', '{owner}');
         INSERT INTO work_context_documents (id, org_id, context_kind, context_id, asset_id, created_by) VALUES (gen_random_uuid(), '{org_id}', 'product', '{prod}', '{asset}', '{owner}');

         INSERT INTO work_approval_links (id, org_id, item_id, request_id, request_step_id, revision) VALUES (gen_random_uuid(), '{org_id}', '{item1}', '{req}', '{step}', 1);
         INSERT INTO work_calendar_sources (org_id, user_id, kind, source_id) VALUES ('{org_id}', '{owner}', 'item', '{item1}');
         INSERT INTO work_time_blocks (id, org_id, item_id, event_id, organizer_id, operation_key, request_hash) VALUES (gen_random_uuid(), '{org_id}', '{item1}', '{ev}', '{owner}', 'op-1', '{hash64}');",
    );
    sqlx::raw_sql(AssertSqlSafe(sql.as_str()))
        .execute(conn)
        .await
        .unwrap();
}

#[tokio::test]
async fn deleting_organization_cascades_every_work_table() {
    let env = Env::new().await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;

    let mut tx = env.pool.begin().await.unwrap();
    seed_all_work_tables(&mut tx, env.org_id, env.owner.id, member.id).await;
    tx.commit().await.unwrap();

    let mut tx = env.pool.begin().await.unwrap();
    set_work_org(&mut tx, env.org_id).await;
    for &table in WORK_TABLES {
        let before = count_rows(&mut tx, table, env.org_id).await;
        assert!(before >= 1, "expected seeded row in {table}");
    }
    tx.commit().await.unwrap();

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(env.org_id)
        .execute(&env.pool)
        .await
        .unwrap();

    let mut tx = env.pool.begin().await.unwrap();
    set_work_org(&mut tx, env.org_id).await;
    for &table in WORK_TABLES {
        let after = count_rows(&mut tx, table, env.org_id).await;
        assert_eq!(after, 0, "expected 0 rows in {table} after org delete");
    }
    tx.commit().await.unwrap();

    env.finish().await;
}

#[tokio::test]
async fn every_work_table_has_direct_org_cascade_fk() {
    let env = Env::new().await;

    let work_tables: Vec<String> = sqlx::query_scalar(
        "SELECT t.relname
         FROM pg_class t
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = 'public'
           AND t.relkind = 'r'
           AND EXISTS (
               SELECT 1 FROM pg_policy p WHERE p.polrelid = t.oid AND p.polname = 'work_org'
           )
         ORDER BY t.relname",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert_eq!(work_tables, WORK_TABLES);

    let missing_cascade: Vec<String> = sqlx::query_scalar(
        "SELECT t.relname
         FROM pg_class t
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = 'org_id' AND NOT a.attisdropped
         WHERE n.nspname = 'public'
           AND t.relkind = 'r'
           AND EXISTS (
               SELECT 1 FROM pg_policy p WHERE p.polrelid = t.oid AND p.polname = 'work_org'
           )
           AND NOT EXISTS (
               SELECT 1 FROM pg_constraint c
               WHERE c.conrelid = t.oid
                 AND c.contype = 'f'
                 AND c.confrelid = 'organizations'::regclass
                 AND c.conkey = ARRAY[a.attnum]
                 AND c.confdeltype = 'c'
           )
         ORDER BY t.relname",
    )
    .fetch_all(&env.pool)
    .await
    .unwrap();
    assert!(
        missing_cascade.is_empty(),
        "Work tables missing direct ON DELETE CASCADE FK to organizations(id): {missing_cascade:?}"
    );

    env.finish().await;
}
