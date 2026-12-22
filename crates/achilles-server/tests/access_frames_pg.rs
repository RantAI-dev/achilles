//! PostgreSQL tests of the revocation frame handlers: who receives a `permission.revoked` or
//! `asset.trashed` hint, with what data, and nobody else. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
#![allow(clippy::too_many_arguments, reason = "tests")]

use std::collections::BTreeSet;

use achilles_db::outbox::{ClaimedOutboxRow, Delivery, DeliveryMode, OutboxAggregateHandler};
use achilles_server::access_frames::{AssetTrashedHandler, PermissionRevokedHandler};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use pg::TestDb;

struct World {
    pool: PgPool,
    org: Uuid,
    owner: Uuid,
    member_a: Uuid,
    member_b: Uuid,
    stranger: Uuid,
    space: Uuid,
    team: Uuid,
    group: Uuid,
    asset: Uuid,
}

async fn insert_user(pool: &PgPool, org: Uuid, name: &str) -> Uuid {
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, $2, 'hash', 'active')",
    )
    .bind(user_id)
    .bind(name)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
    user_id
}

async fn tuple(
    pool: &PgPool,
    org: Uuid,
    object_type: &str,
    object_id: Uuid,
    relation: &str,
    subject_type: &str,
    subject_id: Uuid,
    subject_relation: Option<&str>,
) {
    sqlx::query(
        "INSERT INTO permission_tuples \
         (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
         ON CONFLICT ON CONSTRAINT uq_permission_tuples_tuple DO NOTHING",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(object_type)
    .bind(object_id)
    .bind(relation)
    .bind(subject_type)
    .bind(subject_id)
    .bind(subject_relation)
    .execute(pool)
    .await
    .unwrap();
}

/// A world where A reaches the asset directly and as a Space member, B only through the team,
/// and the stranger has nothing.
async fn world() -> (TestDb, World) {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Org')")
        .bind(org)
        .execute(&pool)
        .await
        .unwrap();
    let owner = insert_user(&pool, org, "Owner").await;
    let member_a = insert_user(&pool, org, "A").await;
    let member_b = insert_user(&pool, org, "B").await;
    let stranger = insert_user(&pool, org, "Stranger").await;
    let space = Uuid::now_v7();
    let team = Uuid::now_v7();
    let group = Uuid::now_v7();
    let asset = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_spaces (id, org_id, name, visibility, default_access, icon, created_by) \
         VALUES ($1, $2, 'Platform', 'private', 'view', 'users', $3)",
    )
    .bind(space)
    .bind(org)
    .bind(owner)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id) \
         VALUES ($1, $2, 'doc', 'Roadmap', $3, $4)",
    )
    .bind(asset)
    .bind(org)
    .bind(owner)
    .bind(space)
    .execute(&pool)
    .await
    .unwrap();
    // Space membership: A directly, B through team#member.
    tuple(&pool, org, "space", space, "member", "user", member_a, None).await;
    tuple(
        &pool,
        org,
        "space",
        space,
        "member",
        "team",
        team,
        Some("member"),
    )
    .await;
    tuple(&pool, org, "team", team, "member", "user", member_b, None).await;
    // The asset sits in the Space and A also holds a direct viewer grant.
    tuple(&pool, org, "asset", asset, "parent", "space", space, None).await;
    tuple(&pool, org, "asset", asset, "viewer", "user", member_a, None).await;
    tuple(&pool, org, "asset", asset, "owner", "user", owner, None).await;
    // The group holds A and B, for the userset-grant case.
    tuple(&pool, org, "group", group, "member", "user", member_a, None).await;
    tuple(&pool, org, "group", group, "member", "user", member_b, None).await;
    (
        db,
        World {
            pool,
            org,
            owner,
            member_a,
            member_b,
            stranger,
            space,
            team,
            group,
            asset,
        },
    )
}

/// Inserts the revocation row for real, so its `created_at` is the moment the revocation
/// landed — the cutoff the handler counts memberships against — and returns the claimed row.
async fn row(
    pool: &PgPool,
    org: Uuid,
    event_type: &str,
    aggregate_type: &str,
    aggregate_id: Uuid,
    payload: serde_json::Value,
) -> ClaimedOutboxRow {
    let id = Uuid::now_v7();
    let mut tx = pool.begin().await.unwrap();
    achilles_db::outbox::insert_outbox_event(
        &mut tx,
        &achilles_db::outbox::NewOutboxEvent {
            id,
            org_id: Some(org),
            event_type: event_type.to_owned(),
            aggregate_type: aggregate_type.to_owned(),
            aggregate_id,
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload: payload.clone(),
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    ClaimedOutboxRow {
        id,
        org_id: Some(org),
        event_type: event_type.to_owned(),
        aggregate_type: aggregate_type.to_owned(),
        aggregate_id,
        delivery_mode: DeliveryMode::Aggregate,
        target: None,
        payload,
        attempts: 0,
        created_at_ms: 0,
        thread_seq: None,
        quoted_thread_seq: None,
    }
}

async fn deliveries(pool: &PgPool, claimed: &ClaimedOutboxRow) -> Vec<Delivery> {
    let mut conn = pool.begin().await.unwrap();
    let handler: &dyn OutboxAggregateHandler = if claimed.aggregate_type == "asset_access" {
        &AssetTrashedHandler
    } else {
        &PermissionRevokedHandler
    };
    handler.deliveries(&mut conn, claimed).await.unwrap()
}

fn recipients(deliveries: &[Delivery]) -> BTreeSet<Uuid> {
    deliveries.iter().map(|d| d.user_id).collect()
}

fn payload(
    w: &World,
    subject_kind: &str,
    object_type: &str,
    object_id: Uuid,
    subject_type: &str,
    subject_id: Uuid,
    subject_relation: Option<&str>,
) -> serde_json::Value {
    json!({
        "orgId": w.org.to_string(),
        "objectType": object_type,
        "objectId": object_id.to_string(),
        "relation": "viewer",
        "subjectKind": subject_kind,
        "subjectType": subject_type,
        "subjectId": subject_id.to_string(),
        "subjectRelation": subject_relation,
    })
}

#[tokio::test]
async fn a_revoked_asset_grant_frames_only_that_person_with_the_asset_id() {
    let (db, w) = world().await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            "permission.revoked",
            "permission_tuple",
            Uuid::now_v7(),
            payload(&w, "principal", "asset", w.asset, "user", w.member_a, None),
        )
        .await,
    )
    .await;
    assert_eq!(recipients(&got), BTreeSet::from([w.member_a]));
    assert_eq!(got[0].data, json!({ "assetId": w.asset.to_string() }));
    db.finish().await;
}

#[tokio::test]
async fn a_revoked_space_membership_frames_only_that_person_with_the_space_id() {
    let (db, w) = world().await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            "permission.revoked",
            "permission_tuple",
            Uuid::now_v7(),
            payload(&w, "principal", "space", w.space, "user", w.member_a, None),
        )
        .await,
    )
    .await;
    assert_eq!(recipients(&got), BTreeSet::from([w.member_a]));
    assert_eq!(got[0].data, json!({ "spaceId": w.space.to_string() }));
    db.finish().await;
}

#[tokio::test]
async fn a_revoked_group_grant_frames_every_group_member_and_nobody_else() {
    let (db, w) = world().await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            "permission.revoked",
            "permission_tuple",
            Uuid::now_v7(),
            payload(
                &w,
                "userset",
                "asset",
                w.asset,
                "group",
                w.group,
                Some("member"),
            ),
        )
        .await,
    )
    .await;
    assert_eq!(recipients(&got), BTreeSet::from([w.member_a, w.member_b]));
    assert!(
        got.iter()
            .all(|d| d.data == json!({ "assetId": w.asset.to_string(), "broad": true }))
    );
    assert!(!recipients(&got).contains(&w.stranger));
    db.finish().await;
}

#[tokio::test]
async fn a_removed_parent_frames_the_old_space_people() {
    let (db, w) = world().await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            "permission.revoked",
            "permission_tuple",
            Uuid::now_v7(),
            payload(&w, "object", "asset", w.asset, "space", w.space, None),
        )
        .await,
    )
    .await;
    // A directly, B through the team userset; the owner is no Space member here.
    assert_eq!(recipients(&got), BTreeSet::from([w.member_a, w.member_b]));
    assert!(
        got.iter()
            .all(|d| d.data == json!({ "assetId": w.asset.to_string(), "broad": true }))
    );
    db.finish().await;
}

#[tokio::test]
async fn a_lowered_default_access_frames_team_and_org_inherited_space_members() {
    let (db, w) = world().await;
    // An org-inherited Space member beside member_b (team-inherited) and member_a (direct).
    // Lowering `default_access` deletes `space#editor@space#member`, a userset whose members
    // arrive through those usersets, so every inherited member is framed, not only direct ones.
    let org_only = insert_user(&w.pool, w.org, "OrgOnly").await;
    tuple(
        &w.pool, w.org, "org", w.org, "member", "user", org_only, None,
    )
    .await;
    tuple(
        &w.pool,
        w.org,
        "space",
        w.space,
        "member",
        "org",
        w.org,
        Some("member"),
    )
    .await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            "permission.revoked",
            "permission_tuple",
            Uuid::now_v7(),
            payload(
                &w,
                "userset",
                "space",
                w.space,
                "space",
                w.space,
                Some("member"),
            ),
        )
        .await,
    )
    .await;
    assert_eq!(
        recipients(&got),
        BTreeSet::from([w.member_a, w.member_b, org_only])
    );
    assert!(
        got.iter()
            .all(|d| d.data == json!({ "spaceId": w.space.to_string(), "broad": true }))
    );
    assert!(!recipients(&got).contains(&w.stranger));
    db.finish().await;
}

#[tokio::test]
async fn a_trashed_asset_frames_everyone_with_access_once() {
    let (db, w) = world().await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            "asset.trashed",
            "asset_access",
            w.asset,
            json!({ "assetId": w.asset.to_string(), "spaceId": w.space.to_string() }),
        )
        .await,
    )
    .await;
    assert_eq!(got.len(), 3, "owner, A and B, each once: {got:?}");
    assert_eq!(
        recipients(&got),
        BTreeSet::from([w.owner, w.member_a, w.member_b])
    );
    assert!(
        got.iter()
            .all(|d| d.data == json!({ "assetId": w.asset.to_string(), "broad": true }))
    );
    db.finish().await;
}

#[tokio::test]
async fn a_large_userset_revocation_frames_each_person_once() {
    let (db, w) = world().await;
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "INSERT INTO users (id, display_name, password_hash, status) \
         SELECT gen_random_uuid(), 'Bulk' || g, 'hash', 'active' FROM generate_series(1, 500) g \
         RETURNING id",
    )
    .fetch_all(&w.pool)
    .await
    .unwrap();
    assert_eq!(ids.len(), 500);
    for id in &ids {
        tuple(&w.pool, w.org, "team", w.team, "member", "user", *id, None).await;
    }
    // The team loses the Space: one userset revocation, one frame per team member.
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            "permission.revoked",
            "permission_tuple",
            Uuid::now_v7(),
            payload(
                &w,
                "userset",
                "space",
                w.space,
                "team",
                w.team,
                Some("member"),
            ),
        )
        .await,
    )
    .await;
    assert_eq!(got.len(), 501, "500 bulk members plus B, each once");
    assert_eq!(recipients(&got).len(), 501);
    assert!(
        got.iter()
            .all(|d| d.data == json!({ "spaceId": w.space.to_string(), "broad": true }))
    );
    db.finish().await;
}

#[tokio::test]
async fn a_member_who_joins_the_group_after_the_revocation_gets_a_bare_hint() {
    let (db, w) = world().await;
    let late = insert_user(&w.pool, w.org, "Late").await;
    // The grant revocation lands first; only then does the late member join the group.
    let claimed = row(
        &w.pool,
        w.org,
        "permission.revoked",
        "permission_tuple",
        Uuid::now_v7(),
        payload(
            &w,
            "userset",
            "asset",
            w.asset,
            "group",
            w.group,
            Some("member"),
        ),
    )
    .await;
    tuple(
        &w.pool, w.org, "group", w.group, "member", "user", late, None,
    )
    .await;
    let got = deliveries(&w.pool, &claimed).await;
    assert_eq!(
        recipients(&got),
        BTreeSet::from([w.member_a, w.member_b, late])
    );
    // The certain members get the asset id; the late joiner gets a bare hint: no id, so the
    // frame never tells someone who joined after the revocation that the asset exists.
    for d in &got {
        if d.user_id == late {
            assert_eq!(d.data, json!({}), "late joiner frame: {d:?}");
        } else {
            assert_eq!(
                d.data,
                json!({ "assetId": w.asset.to_string(), "broad": true }),
                "certain frame: {d:?}"
            );
        }
    }
    db.finish().await;
}

#[tokio::test]
async fn a_member_who_joins_the_old_space_after_the_move_gets_a_bare_hint() {
    let (db, w) = world().await;
    let late = insert_user(&w.pool, w.org, "Late").await;
    let claimed = row(
        &w.pool,
        w.org,
        "permission.revoked",
        "permission_tuple",
        Uuid::now_v7(),
        payload(&w, "object", "asset", w.asset, "space", w.space, None),
    )
    .await;
    tuple(
        &w.pool, w.org, "space", w.space, "member", "user", late, None,
    )
    .await;
    let got = deliveries(&w.pool, &claimed).await;
    assert_eq!(
        recipients(&got),
        BTreeSet::from([w.member_a, w.member_b, late])
    );
    for d in &got {
        if d.user_id == late {
            assert_eq!(d.data, json!({}), "late joiner frame: {d:?}");
        } else {
            assert_eq!(
                d.data,
                json!({ "assetId": w.asset.to_string(), "broad": true }),
                "certain frame: {d:?}"
            );
        }
    }
    db.finish().await;
}

/// Begins a transaction, writes the outbox row inside it and keeps the transaction open, so a
/// second connection can interleave a commit between this transaction's start and its commit.
/// Returns the transaction and the claimed row as the dispatcher would see it after the commit.
async fn open_revocation<'a>(
    pool: &'a PgPool,
    org: Uuid,
    event_type: &str,
    aggregate_type: &str,
    aggregate_id: Uuid,
    payload: serde_json::Value,
) -> (sqlx::Transaction<'a, sqlx::Postgres>, ClaimedOutboxRow) {
    let id = Uuid::now_v7();
    let mut tx = pool.begin().await.unwrap();
    achilles_db::outbox::insert_outbox_event(
        &mut tx,
        &achilles_db::outbox::NewOutboxEvent {
            id,
            org_id: Some(org),
            event_type: event_type.to_owned(),
            aggregate_type: aggregate_type.to_owned(),
            aggregate_id,
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload: payload.clone(),
        },
    )
    .await
    .unwrap();
    (
        tx,
        ClaimedOutboxRow {
            id,
            org_id: Some(org),
            event_type: event_type.to_owned(),
            aggregate_type: aggregate_type.to_owned(),
            aggregate_id,
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload,
            attempts: 0,
            created_at_ms: 0,
            thread_seq: None,
            quoted_thread_seq: None,
        },
    )
}

/// Inserts one membership tuple inside `tx` and commits it.
async fn join_in(
    mut tx: sqlx::Transaction<'_, sqlx::Postgres>,
    org: Uuid,
    object_type: &str,
    object_id: Uuid,
    user_id: Uuid,
) {
    sqlx::query(
        "INSERT INTO permission_tuples \
         (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) \
         VALUES ($1, $2, $3, $4, 'member', 'user', $5, NULL) \
         ON CONFLICT ON CONSTRAINT uq_permission_tuples_tuple DO NOTHING",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(object_type)
    .bind(object_id)
    .bind(user_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn a_joiner_who_commits_before_the_revocation_commits_gets_a_bare_hint() {
    let (db, w) = world().await;
    let joiner = insert_user(&w.pool, w.org, "Joiner").await;
    // The revoking transaction starts first — its now() becomes the row's created_at — but the
    // joiner's transaction starts after it and commits before it. The membership therefore
    // existed when the revocation committed, yet its created_at is later than the row's:
    // nobody is missed, and the joiner learns no asset id.
    let (deleter, claimed) = open_revocation(
        &w.pool,
        w.org,
        "permission.revoked",
        "permission_tuple",
        Uuid::now_v7(),
        payload(
            &w,
            "userset",
            "asset",
            w.asset,
            "group",
            w.group,
            Some("member"),
        ),
    )
    .await;
    let join_tx = w.pool.begin().await.unwrap();
    join_in(join_tx, w.org, "group", w.group, joiner).await;
    deleter.commit().await.unwrap();
    let got = deliveries(&w.pool, &claimed).await;
    assert_eq!(
        recipients(&got),
        BTreeSet::from([w.member_a, w.member_b, joiner])
    );
    for d in &got {
        if d.user_id == joiner {
            assert_eq!(d.data, json!({}), "joiner frame: {d:?}");
        } else {
            assert_eq!(
                d.data,
                json!({ "assetId": w.asset.to_string(), "broad": true }),
                "certain frame: {d:?}"
            );
        }
    }
    db.finish().await;
}

#[tokio::test]
async fn a_space_joiner_who_commits_before_the_move_commits_gets_a_bare_hint() {
    let (db, w) = world().await;
    let joiner = insert_user(&w.pool, w.org, "Joiner").await;
    let (deleter, claimed) = open_revocation(
        &w.pool,
        w.org,
        "permission.revoked",
        "permission_tuple",
        Uuid::now_v7(),
        payload(&w, "object", "asset", w.asset, "space", w.space, None),
    )
    .await;
    let join_tx = w.pool.begin().await.unwrap();
    join_in(join_tx, w.org, "space", w.space, joiner).await;
    deleter.commit().await.unwrap();
    let got = deliveries(&w.pool, &claimed).await;
    assert_eq!(
        recipients(&got),
        BTreeSet::from([w.member_a, w.member_b, joiner])
    );
    for d in &got {
        if d.user_id == joiner {
            assert_eq!(d.data, json!({}), "joiner frame: {d:?}");
        } else {
            assert_eq!(
                d.data,
                json!({ "assetId": w.asset.to_string(), "broad": true }),
                "certain frame: {d:?}"
            );
        }
    }
    db.finish().await;
}

#[tokio::test]
async fn a_space_joiner_who_commits_before_the_trash_commits_gets_a_bare_hint() {
    let (db, w) = world().await;
    let joiner = insert_user(&w.pool, w.org, "Joiner").await;
    let (deleter, claimed) = open_revocation(
        &w.pool,
        w.org,
        "asset.trashed",
        "asset_access",
        w.asset,
        json!({ "assetId": w.asset.to_string(), "spaceId": w.space.to_string() }),
    )
    .await;
    let join_tx = w.pool.begin().await.unwrap();
    join_in(join_tx, w.org, "space", w.space, joiner).await;
    deleter.commit().await.unwrap();
    let got = deliveries(&w.pool, &claimed).await;
    assert_eq!(
        recipients(&got),
        BTreeSet::from([w.owner, w.member_a, w.member_b, joiner])
    );
    for d in &got {
        if d.user_id == joiner {
            assert_eq!(d.data, json!({}), "joiner frame: {d:?}");
        } else {
            assert_eq!(
                d.data,
                json!({ "assetId": w.asset.to_string(), "broad": true }),
                "certain frame: {d:?}"
            );
        }
    }
    db.finish().await;
}

#[tokio::test]
async fn a_guest_space_viewer_is_framed_on_move_and_trash() {
    let (db, w) = world().await;
    let guest = insert_user(&w.pool, w.org, "Guest").await;
    tuple(
        &w.pool, w.org, "space", w.space, "viewer", "guest", guest, None,
    )
    .await;
    let moved = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            "permission.revoked",
            "permission_tuple",
            Uuid::now_v7(),
            payload(&w, "object", "asset", w.asset, "space", w.space, None),
        )
        .await,
    )
    .await;
    assert!(recipients(&moved).contains(&guest), "move: {moved:?}");
    let trashed = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            "asset.trashed",
            "asset_access",
            w.asset,
            json!({ "assetId": w.asset.to_string(), "spaceId": w.space.to_string() }),
        )
        .await,
    )
    .await;
    assert!(recipients(&trashed).contains(&guest), "trash: {trashed:?}");
    db.finish().await;
}

/// Captures every frame the dispatcher publishes, in order.
struct Capture(std::sync::Mutex<Vec<(Uuid, Uuid, String, serde_json::Value)>>);

impl achilles_db::outbox::Fanout for Capture {
    fn publish_to_user(
        &self,
        org_id: Uuid,
        user_id: Uuid,
        event: achilles_db::outbox::RealtimeEvent,
    ) {
        self.0
            .lock()
            .unwrap()
            .push((org_id, user_id, event.event_type, event.data));
    }
}

#[tokio::test]
async fn the_dispatcher_publishes_a_revocation_frame_from_the_real_handler() {
    let (db, w) = world().await;
    // One pending principal revocation row, as `PgTupleWriter::delete` writes it.
    let mut tx = w.pool.begin().await.unwrap();
    achilles_db::outbox::insert_outbox_event(
        &mut tx,
        &achilles_db::outbox::NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(w.org),
            event_type: "permission.revoked".to_owned(),
            aggregate_type: "permission_tuple".to_owned(),
            aggregate_id: Uuid::now_v7(),
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload: payload(&w, "principal", "asset", w.asset, "user", w.member_a, None),
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let router = achilles_db::outbox::OutboxRouter::new()
        .register(std::sync::Arc::new(PermissionRevokedHandler))
        .unwrap();
    let capture = Capture(std::sync::Mutex::new(Vec::new()));
    let outcome = achilles_db::outbox::process_outbox_batch(&w.pool, &router, &capture, 10)
        .await
        .unwrap();
    assert_eq!(outcome.claimed, 1);
    assert!(outcome.progressed());
    let frames = capture.0.into_inner().unwrap();
    assert_eq!(frames.len(), 1, "{frames:?}");
    let (org_id, user_id, event_type, data) = &frames[0];
    assert_eq!(*org_id, w.org);
    assert_eq!(*user_id, w.member_a);
    assert_eq!(event_type, "permission.revoked");
    assert_eq!(*data, json!({ "assetId": w.asset.to_string() }));
    db.finish().await;
}
