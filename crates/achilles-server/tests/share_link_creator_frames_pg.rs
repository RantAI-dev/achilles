//! PostgreSQL tests of the revocation frames a share-link creator's loss sends: when a tuple
//! deletion may have taken the creator's right to share, everyone who opened the file through
//! that creator's live link gets the same `permission.revoked` hint (asset id only), so the
//! open tab re-reads at once instead of waiting for its next read. Needs `--features pg-tests`
//! and `TEST_DATABASE_URL`.
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
#![allow(clippy::too_many_arguments, reason = "tests")]

use std::collections::BTreeSet;

use achilles_db::outbox::{ClaimedOutboxRow, Delivery, DeliveryMode, OutboxAggregateHandler};
use achilles_server::access_frames::PermissionRevokedHandler;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use pg::TestDb;

struct World {
    pool: PgPool,
    org: Uuid,
    creator: Uuid,
    creator2: Uuid,
    viewer: Uuid,
    viewer2: Uuid,
    stranger: Uuid,
    space: Uuid,
    team: Uuid,
    asset: Uuid,
    link: Uuid,
    link2: Uuid,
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

/// `creator` made `link` on `asset`; `viewer` opened it (a use row). `creator2` and `viewer2`
/// mirror that on a second asset, so a revocation for one creator must never reach the other's
/// opener. The creator is a Space member and a team member, beside a team grant on the Space.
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
    let creator = insert_user(&pool, org, "Creator").await;
    let creator2 = insert_user(&pool, org, "Creator2").await;
    let viewer = insert_user(&pool, org, "Viewer").await;
    let viewer2 = insert_user(&pool, org, "Viewer2").await;
    let stranger = insert_user(&pool, org, "Stranger").await;
    let space = Uuid::now_v7();
    let team = Uuid::now_v7();
    let asset = Uuid::now_v7();
    let asset2 = Uuid::now_v7();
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
    tuple(&pool, org, "space", space, "member", "user", creator, None).await;
    tuple(&pool, org, "team", team, "member", "user", creator, None).await;
    tuple(
        &pool,
        org,
        "space",
        space,
        "editor",
        "team",
        team,
        Some("member"),
    )
    .await;
    for (asset_id, title) in [(asset, "Roadmap"), (asset2, "Budget")] {
        sqlx::query(
            "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id) \
             VALUES ($1, $2, 'doc', $3, $4, $5)",
        )
        .bind(asset_id)
        .bind(org)
        .bind(title)
        .bind(owner)
        .bind(space)
        .execute(&pool)
        .await
        .unwrap();
    }
    let link = Uuid::now_v7();
    let link2 = Uuid::now_v7();
    for (link_id, asset_id, created_by, opener, fill) in [
        (link, asset, creator, viewer, 7u8),
        (link2, asset2, creator2, viewer2, 9u8),
    ] {
        sqlx::query(
            "INSERT INTO workspace_share_links \
             (id, org_id, asset_id, token_hash, role, audience, created_by) \
             VALUES ($1, $2, $3, $4, 'viewer', 'members', $5)",
        )
        .bind(link_id)
        .bind(org)
        .bind(asset_id)
        .bind(vec![fill; 32])
        .bind(created_by)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO workspace_share_link_uses (org_id, link_id, user_id) VALUES ($1, $2, $3)",
        )
        .bind(org)
        .bind(link_id)
        .bind(opener)
        .execute(&pool)
        .await
        .unwrap();
    }
    (
        db,
        World {
            pool,
            org,
            creator,
            creator2,
            viewer,
            viewer2,
            stranger,
            space,
            team,
            asset,
            link,
            link2,
        },
    )
}

/// Inserts the revocation row for real, so its `created_at` is the moment the revocation
/// landed, and returns the claimed row.
async fn row(pool: &PgPool, org: Uuid, payload: serde_json::Value) -> ClaimedOutboxRow {
    let id = Uuid::now_v7();
    let mut tx = pool.begin().await.unwrap();
    achilles_db::outbox::insert_outbox_event(
        &mut tx,
        &achilles_db::outbox::NewOutboxEvent {
            id,
            org_id: Some(org),
            event_type: "permission.revoked".to_owned(),
            aggregate_type: "permission_tuple".to_owned(),
            aggregate_id: Uuid::now_v7(),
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
        event_type: "permission.revoked".to_owned(),
        aggregate_type: "permission_tuple".to_owned(),
        aggregate_id: Uuid::now_v7(),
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
    PermissionRevokedHandler
        .deliveries(&mut conn, claimed)
        .await
        .unwrap()
}

fn payload(
    w: &World,
    subject_kind: &str,
    object_type: &str,
    object_id: Uuid,
    relation: &str,
    subject_type: &str,
    subject_id: Uuid,
    subject_relation: Option<&str>,
) -> serde_json::Value {
    json!({
        "orgId": w.org.to_string(),
        "objectType": object_type,
        "objectId": object_id.to_string(),
        "relation": relation,
        "subjectKind": subject_kind,
        "subjectType": subject_type,
        "subjectId": subject_id.to_string(),
        "subjectRelation": subject_relation,
    })
}

/// Every frame `user` receives, in delivery order.
fn frames_for(got: &[Delivery], user: Uuid) -> Vec<serde_json::Value> {
    got.iter()
        .filter(|d| d.user_id == user)
        .map(|d| d.data.clone())
        .collect()
}

#[tokio::test]
async fn deactivating_the_creator_frames_the_link_opener_with_the_asset_id_only() {
    let (db, w) = world().await;
    // Deactivation deletes the creator's org tuples: one `org#member@creator` row lands.
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            payload(
                &w,
                "principal",
                "org",
                w.org,
                "member",
                "user",
                w.creator,
                None,
            ),
        )
        .await,
    )
    .await;
    assert_eq!(
        frames_for(&got, w.viewer),
        [json!({ "assetId": w.asset.to_string() })]
    );
    assert_eq!(frames_for(&got, w.creator), [json!({})]);
    assert!(
        frames_for(&got, w.viewer2).is_empty(),
        "another creator's opener: {got:?}"
    );
    assert!(frames_for(&got, w.stranger).is_empty(), "stranger: {got:?}");
    // No title, token or other id rides along: only the asset id the opener already saw.
    for delivery in &got {
        let text = delivery.data.to_string();
        assert!(
            !text.contains("Roadmap") && !text.contains("Budget"),
            "leak: {text}"
        );
        for key in delivery.data.as_object().unwrap().keys() {
            assert!(
                ["assetId", "spaceId", "broad"].contains(&key.as_str()),
                "key {key}"
            );
        }
    }
    db.finish().await;
}

#[tokio::test]
async fn removing_the_creator_from_the_space_frames_the_link_opener() {
    let (db, w) = world().await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            payload(
                &w,
                "principal",
                "space",
                w.space,
                "editor",
                "user",
                w.creator,
                None,
            ),
        )
        .await,
    )
    .await;
    assert_eq!(
        frames_for(&got, w.viewer),
        [json!({ "assetId": w.asset.to_string() })]
    );
    assert_eq!(
        frames_for(&got, w.creator),
        [json!({ "spaceId": w.space.to_string() })]
    );
    assert!(
        frames_for(&got, w.viewer2).is_empty(),
        "another creator's opener: {got:?}"
    );
    db.finish().await;
}

#[tokio::test]
async fn revoking_the_creators_asset_grant_frames_the_link_opener_once() {
    let (db, w) = world().await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            payload(
                &w,
                "principal",
                "asset",
                w.asset,
                "editor",
                "user",
                w.creator,
                None,
            ),
        )
        .await,
    )
    .await;
    assert_eq!(
        frames_for(&got, w.viewer),
        [json!({ "assetId": w.asset.to_string() })]
    );
    assert_eq!(
        frames_for(&got, w.creator),
        [json!({ "assetId": w.asset.to_string() })]
    );
    let recipients: BTreeSet<Uuid> = got.iter().map(|d| d.user_id).collect();
    assert_eq!(recipients, BTreeSet::from([w.creator, w.viewer]));
    db.finish().await;
}

#[tokio::test]
async fn removing_the_creator_from_the_team_frames_the_link_opener() {
    let (db, w) = world().await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            payload(
                &w,
                "principal",
                "team",
                w.team,
                "member",
                "user",
                w.creator,
                None,
            ),
        )
        .await,
    )
    .await;
    assert_eq!(
        frames_for(&got, w.viewer),
        [json!({ "assetId": w.asset.to_string() })]
    );
    assert_eq!(frames_for(&got, w.creator), [json!({})]);
    db.finish().await;
}

#[tokio::test]
async fn a_userset_revocation_frames_the_openers_of_every_member_creator() {
    let (db, w) = world().await;
    // The Space loses its team editors: `space#editor@team#member` is deleted, and the
    // creator reaches the Space only through the team.
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            payload(
                &w,
                "userset",
                "space",
                w.space,
                "editor",
                "team",
                w.team,
                Some("member"),
            ),
        )
        .await,
    )
    .await;
    assert_eq!(
        frames_for(&got, w.viewer),
        [json!({ "assetId": w.asset.to_string() })]
    );
    assert_eq!(
        frames_for(&got, w.creator),
        [json!({ "spaceId": w.space.to_string() })]
    );
    assert!(
        frames_for(&got, w.viewer2).is_empty(),
        "another creator's opener: {got:?}"
    );
    db.finish().await;
}

#[tokio::test]
async fn a_revoked_or_expired_link_frames_no_opener() {
    let (db, w) = world().await;
    sqlx::query(
        "UPDATE workspace_share_links SET revoked_at = now(), revoked_by = $2 WHERE id = $1",
    )
    .bind(w.link)
    .bind(w.creator)
    .execute(&w.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE workspace_share_links SET expires_at = now() - interval '1 hour' WHERE id = $1",
    )
    .bind(w.link2)
    .execute(&w.pool)
    .await
    .unwrap();
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            payload(
                &w,
                "principal",
                "org",
                w.org,
                "member",
                "user",
                w.creator,
                None,
            ),
        )
        .await,
    )
    .await;
    assert!(
        frames_for(&got, w.viewer).is_empty(),
        "revoked link opener: {got:?}"
    );
    let got2 = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            payload(
                &w,
                "principal",
                "org",
                w.org,
                "member",
                "user",
                w.creator2,
                None,
            ),
        )
        .await,
    )
    .await;
    assert!(
        frames_for(&got2, w.viewer2).is_empty(),
        "expired link opener: {got2:?}"
    );
    db.finish().await;
}

/// Adds a second asset whose live link the same creator made and the same viewer opened.
async fn second_opened_asset(w: &World) -> Uuid {
    let owner: Uuid =
        sqlx::query_scalar("SELECT owner_id FROM workspace_assets WHERE org_id = $1 AND id = $2")
            .bind(w.org)
            .bind(w.asset)
            .fetch_one(&w.pool)
            .await
            .unwrap();
    let asset = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id) \
         VALUES ($1, $2, 'doc', 'Second', $3, $4)",
    )
    .bind(asset)
    .bind(w.org)
    .bind(owner)
    .bind(w.space)
    .execute(&w.pool)
    .await
    .unwrap();
    let link = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_share_links \
         (id, org_id, asset_id, token_hash, role, audience, created_by) \
         VALUES ($1, $2, $3, $4, 'viewer', 'members', $5)",
    )
    .bind(link)
    .bind(w.org)
    .bind(asset)
    .bind(vec![11u8; 32])
    .bind(w.creator)
    .execute(&w.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_share_link_uses (org_id, link_id, user_id) VALUES ($1, $2, $3)",
    )
    .bind(w.org)
    .bind(link)
    .bind(w.viewer)
    .execute(&w.pool)
    .await
    .unwrap();
    asset
}

#[tokio::test]
async fn one_viewer_opening_two_assets_gets_one_coalesced_frame_per_row() {
    let (db, w) = world().await;
    // The dispatcher stamps every delivery of this row with the row id, and the client drops
    // a second frame with an id it already saw: two deliveries for the viewer would lose one.
    let _second = second_opened_asset(&w).await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            payload(
                &w,
                "principal",
                "org",
                w.org,
                "member",
                "user",
                w.creator,
                None,
            ),
        )
        .await,
    )
    .await;
    assert_eq!(
        frames_for(&got, w.viewer),
        [json!({ "broad": true })],
        "one bare broad hint for the two opened assets: {got:?}"
    );
    assert_eq!(frames_for(&got, w.creator), [json!({})]);
    assert_eq!(got.len(), 2, "one delivery per person: {got:?}");
    db.finish().await;
}

#[tokio::test]
async fn a_main_and_opener_frame_for_one_person_coalesce_to_one_bare_hint() {
    let (db, w) = world().await;
    // The viewer is a team member too: the row frames them for the Space and, as an opener
    // of the creator's link, for the asset. One delivery must survive the coalescing.
    tuple(
        &w.pool, w.org, "team", w.team, "member", "user", w.viewer, None,
    )
    .await;
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            payload(
                &w,
                "userset",
                "space",
                w.space,
                "editor",
                "team",
                w.team,
                Some("member"),
            ),
        )
        .await,
    )
    .await;
    assert_eq!(
        frames_for(&got, w.viewer),
        [json!({ "broad": true })],
        "main and opener frames coalesce to one bare broad hint: {got:?}"
    );
    assert_eq!(
        frames_for(&got, w.creator),
        [json!({ "spaceId": w.space.to_string(), "broad": true })]
    );
    db.finish().await;
}

#[tokio::test]
async fn an_unrelated_object_type_frames_no_opener() {
    let (db, w) = world().await;
    // A tuple on an object no share creator can hold standing through: the person is still
    // framed as before, but no link opener is.
    let got = deliveries(
        &w.pool,
        &row(
            &w.pool,
            w.org,
            payload(
                &w,
                "principal",
                "room",
                Uuid::now_v7(),
                "member",
                "user",
                w.creator,
                None,
            ),
        )
        .await,
    )
    .await;
    assert!(frames_for(&got, w.viewer).is_empty(), "opener: {got:?}");
    assert_eq!(frames_for(&got, w.creator), [json!({})]);
    db.finish().await;
}

#[tokio::test]
async fn the_live_creator_index_exists() {
    let (db, w) = world().await;
    let found: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_indexes \
         WHERE schemaname = 'public' AND tablename = 'workspace_share_links' \
           AND indexname = 'idx_workspace_share_links_live_creator'",
    )
    .fetch_one(&w.pool)
    .await
    .unwrap();
    assert_eq!(found, 1);
    db.finish().await;
}
