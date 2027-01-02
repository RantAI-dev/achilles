#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! An asset shared with a chat: who reads the chat's name from its grant list, who is told
//! when it is trashed or its chat grant is removed, whether the shallow permission lists
//! match the full ones, and what a read shows while its reader is removed from the chat.
//! Needs `--features pg-tests`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "chat_grant_name_pg/support.rs"]
mod support;

use achilles_auth::OrgRole;
use achilles_db::outbox::{ClaimedOutboxRow, DeliveryMode, OutboxAggregateHandler};
use achilles_perm::{
    ObjectType, OrgId, PermissionService, PgPermissionService, Relation, Subject, SubjectType,
};
use achilles_server::access_frames::{AssetTrashedHandler, PermissionRevokedHandler};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use support::{Person, World, call, commit, exec, id_of};
use uuid::Uuid;

#[tokio::test]
async fn an_owner_who_left_the_chat_no_longer_reads_its_name() {
    let world = World::new().await;
    let writer = world.member("sari").await;
    let chat = world.channel(&world.owner, "Site crew", &[&writer]).await;
    let base = world.shared_base(&writer, chat, "Site report").await;
    let uri = format!("/v1/workspace/assets/{base}/grants");
    let name = |listed: Value| listed["data"][0]["subject"]["displayName"].clone();

    let list = call(&writer, "GET", uri.clone(), None);
    assert_eq!(
        name(world.ok(list, StatusCode::OK).await),
        json!("Site crew")
    );
    let leave = call(
        &writer,
        "POST",
        format!("/v1/conversations/{chat}/leave"),
        None,
    );
    world.ok(leave, StatusCode::NO_CONTENT).await;
    let list = call(&writer, "GET", uri, None);
    assert_eq!(name(world.ok(list, StatusCode::OK).await), Value::Null);
    world.finish().await;
}

/// The outbox rows of `event` about `asset` that are there now.
async fn events(world: &World, event: &str, asset: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT id FROM outbox_events WHERE event_type = $1 AND (aggregate_id = $2 \
         OR payload->>'objectId' = $2::text OR payload->>'assetId' = $2::text)",
    )
    .bind(event)
    .bind(asset)
    .fetch_all(&world.pool)
    .await
    .unwrap()
}

/// The people the handler frames for the outbox rows of `event` about `asset` that are not
/// among the `earlier` ones.
async fn framed(
    world: &World,
    handler: &dyn OutboxAggregateHandler,
    event: &str,
    asset: Uuid,
    earlier: &[Uuid],
) -> Vec<Uuid> {
    let mut fresh = events(world, event, asset).await;
    fresh.retain(|id| !earlier.contains(id));
    let rows = sqlx::query(
        "SELECT id, org_id, aggregate_type, aggregate_id, payload FROM outbox_events \
         WHERE id = ANY($1)",
    )
    .bind(&fresh)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert!(!rows.is_empty(), "no new {event} row for the asset");
    let mut people = Vec::new();
    let mut conn = world.pool.acquire().await.unwrap();
    for row in rows {
        let claimed = ClaimedOutboxRow {
            id: row.get("id"),
            org_id: row.get("org_id"),
            event_type: event.to_owned(),
            aggregate_type: row.get("aggregate_type"),
            aggregate_id: row.get("aggregate_id"),
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload: row.get::<Value, _>("payload"),
            attempts: 0,
            created_at_ms: 0,
            thread_seq: None,
            quoted_thread_seq: None,
        };
        let deliveries = handler.deliveries(&mut conn, &claimed).await.unwrap();
        people.extend(deliveries.iter().map(|d| d.user_id));
    }
    people
}

/// What a removal from the chat writes, on the connection that holds a request.
async fn remove_from_chat(holder: &mut PgConnection, chat: Uuid, user: Uuid) {
    let roster = "DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2";
    assert_eq!(exec(holder, roster, &[chat, user]).await, 1);
    let tuple = "DELETE FROM permission_tuples WHERE object_type = 'conversation' \
                 AND object_id = $1 AND subject_id = $2";
    assert_eq!(exec(holder, tuple, &[chat, user]).await, 1);
}

#[tokio::test]
async fn a_guest_of_the_chat_is_never_told_that_the_asset_was_trashed_or_unshared() {
    let world = World::new().await;
    let member = world.member("sari").await;
    let guest = world.person("vendor", OrgRole::Guest).await;
    let chat = world
        .channel(&world.owner, "Vendor review", &[&member, &guest])
        .await;
    let shared = world.shared_base(&world.owner, chat, "Vendor notes").await;

    let uri = format!("/v1/workspace/assets/{shared}/trash");
    let trash = call(&world.owner, "POST", uri, None);
    world.ok(trash, StatusCode::OK).await;
    let told = framed(&world, &AssetTrashedHandler, "asset.trashed", shared, &[]).await;
    assert!(told.contains(&member.id), "the member is told");
    assert!(!told.contains(&guest.id), "the guest is not");
    let uri = format!("/v1/workspace/assets/{shared}/restore");
    let restore = call(&world.owner, "POST", uri, None);
    world.ok(restore, StatusCode::OK).await;

    let uri = format!("/v1/workspace/assets/{shared}/grants");
    let list = call(&world.owner, "GET", uri.clone(), None);
    let grant = id_of(&world.ok(list, StatusCode::OK).await["data"][0]["id"]);
    for role in ["commenter", "editor"] {
        let body = json!({ "role": role });
        let patch = call(&world.owner, "PATCH", format!("{uri}/{grant}"), Some(body));
        world.ok(patch, StatusCode::OK).await;
    }
    let shared_count = "SELECT count(*) FROM outbox_events \
                  WHERE event_type = 'workspace.asset_shared' AND org_id = $1";
    assert_eq!(
        world.count(shared_count, world.org_id).await,
        0,
        "a chat is not notified"
    );
    // The role changes above revoked tuples too. Only what the removal writes counts here.
    let earlier = events(&world, "permission.revoked", shared).await;
    let remove = call(&world.owner, "DELETE", format!("{uri}/{grant}"), None);
    world.ok(remove, StatusCode::NO_CONTENT).await;
    let told = framed(
        &world,
        &PermissionRevokedHandler,
        "permission.revoked",
        shared,
        &earlier,
    )
    .await;
    assert!(told.contains(&member.id), "the member is told");
    assert!(!told.contains(&guest.id), "the guest is not");
    world.finish().await;
}

#[tokio::test]
async fn the_shallow_lists_of_assets_and_chats_are_the_full_ones_for_everybody() {
    let world = World::new().await;
    let member = world.member("sari").await;
    let outsider = world.member("yoga").await;
    let guest = world.person("vendor", OrgRole::Guest).await;
    let chat = world
        .channel(&world.owner, "Vendor review", &[&member, &guest])
        .await;
    let shared = world.shared_base(&world.owner, chat, "Vendor notes").await;

    let perm = PgPermissionService::new(world.pool.clone());
    let org = OrgId::new(world.org_id).unwrap();
    let viewer = Relation::new("viewer").unwrap();
    let asset = ObjectType::new("asset").unwrap();
    let in_chat = Relation::new("member").unwrap();
    let chats = ObjectType::new("conversation").unwrap();
    // Whether they see the asset, and whether they are in the chat.
    let cases: [(&Person, SubjectType, bool, bool); 3] = [
        (&member, SubjectType::User, true, true),
        (&guest, SubjectType::Guest, false, true),
        (&outsider, SubjectType::User, false, false),
    ];
    for (who, kind, sees, is_in) in cases {
        let subject = Subject::new(kind, who.id).unwrap();
        let full = perm.list_objects(org, &subject, &viewer, &asset);
        let shallow = perm.list_objects_shallow(org, &subject, &viewer, &asset);
        let (full, shallow) = (full.await.unwrap(), shallow.await.unwrap());
        assert_eq!(full.contains(&shared), sees, "{kind:?}");
        assert_eq!(shallow, full, "{kind:?}");
        let full = perm.list_objects(org, &subject, &in_chat, &chats);
        let shallow = perm.list_objects_shallow(org, &subject, &in_chat, &chats);
        let (full, shallow) = (full.await.unwrap(), shallow.await.unwrap());
        assert_eq!(full.contains(&chat), is_in, "{kind:?}");
        assert_eq!(shallow, full, "{kind:?}");
    }
    world.finish().await;
}

#[tokio::test]
async fn a_read_under_way_while_its_reader_is_removed_shows_nothing_that_came_after() {
    for listed in [true, false] {
        let world = World::new().await;
        let reader = world.member("sari").await;
        let chat = world.channel(&world.owner, "Site crew", &[&reader]).await;
        let shared = world.shared_base(&world.owner, chat, "Site report").await;
        let private = world.asset(&world.owner, "base", "Budget").await;
        let uri = if listed {
            "/v1/workspace/assets?view=shared_with_me".to_owned()
        } else {
            format!("/v1/workspace/assets/{shared}")
        };
        // The read has judged the reader's chats and waits here to read the assets.
        let (mut holder, pid) = world.holder().await;
        let lock = "LOCK TABLE workspace_assets IN ACCESS EXCLUSIVE MODE";
        exec(&mut holder, lock, &[]).await;
        let (_, read) = world.behind(pid, call(&reader, "GET", uri, None)).await;
        remove_from_chat(&mut holder, chat, reader.id).await;
        let rename = "UPDATE workspace_assets SET title = 'Renamed afterwards' WHERE id = $1";
        exec(&mut holder, rename, &[shared]).await;
        let grant = "INSERT INTO workspace_asset_grants (id, org_id, asset_id, subject_type, \
                     subject_id, role) \
                     VALUES (gen_random_uuid(), $1, $2, 'conversation', $3, 'editor')";
        exec(&mut holder, grant, &[world.org_id, private, chat]).await;
        commit(holder).await;

        let (status, body) = read.await.unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        let titles: Vec<&Value> = match body["data"].as_array() {
            Some(rows) => rows.iter().map(|row| &row["title"]).collect(),
            None => vec![&body["title"]],
        };
        assert_eq!(titles, ["Site report"], "listed: {listed}");
        world.finish().await;
    }
}
