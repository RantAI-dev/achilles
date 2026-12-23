#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! A Doc created from a chat against PostgreSQL: rollback, the races with leave, removal and
//! deactivation, and every place that reads the new grant subject. Races hold a lock on a second
//! connection and read `pg_stat_activity`. Written before the build; do not edit to make a test
//! pass. Needs `--features pg-tests`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "doc_from_chat_pg/support.rs"]
mod support;

use achilles_auth::OrgRole;
use achilles_collab::RecheckScope;
use achilles_collab::revocation::recheck_scope_for;
use achilles_db::outbox::{ClaimedOutboxRow, DeliveryMode, OutboxAggregateHandler};
use achilles_perm::{
    ObjectType, OrgId, PermissionService, PgPermissionService, Relation, Subject, SubjectType,
};
use achilles_server::access_frames::{AssetTrashedHandler, PermissionRevokedHandler};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use support::{Person, World, call, comment, commit, create_doc, exec, id_of, logged};
use uuid::Uuid;

#[test]
fn a_chat_member_tuple_that_goes_rechecks_only_that_persons_sockets() {
    let (org, chat, user) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    let payload = json!({
        "orgId": org, "subjectKind": "principal", "subjectType": "user", "subjectId": user,
        "objectType": "conversation", "objectId": chat, "relation": "member",
    });
    let scope = recheck_scope_for(Some(org), &payload);
    let only = RecheckScope::OrgUser {
        org_id: org,
        user_id: user,
    };
    assert_eq!(scope, Some((org, only)));
}

/// The assets the creator wrote nothing about: every trace a rolled back create could leave.
async fn assert_nothing_created(world: &World, chat: Uuid) {
    let traces = [
        "SELECT count(*) FROM workspace_assets WHERE title = 'Rollout checklist' AND org_id = $1",
        "SELECT count(*) FROM workspace_asset_grants WHERE org_id = $1",
        "SELECT count(*) FROM idempotency_keys WHERE scope = 'chat_doc_create' AND $1::uuid IS NOT NULL",
    ];
    for sql in traces {
        assert_eq!(world.count(sql, world.org_id).await, 0, "{sql}");
    }
    let cards = "SELECT count(*) FROM messages WHERE conversation_id = $1 AND kind = 'card'";
    assert_eq!(world.count(cards, chat).await, 0);
}

#[tokio::test]
async fn a_create_that_waits_for_the_chat_judges_it_again_and_leaves_nothing_behind() {
    enum Meanwhile {
        CreatorRemoved,
        ChatArchived,
    }
    let cases = [
        (
            Meanwhile::CreatorRemoved,
            StatusCode::NOT_FOUND,
            "not_found",
        ),
        (
            Meanwhile::ChatArchived,
            StatusCode::CONFLICT,
            "conversation_archived",
        ),
    ];
    for (meanwhile, status, code) in cases {
        let world = World::new().await;
        let creator = world.member("dimas").await;
        let chat = world.channel(&world.owner, "Rollout", &[&creator]).await;
        let (mut holder, pid) = world.holder().await;
        let lock = "SELECT 1 FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE";
        exec(&mut holder, lock, &[chat]).await;
        let request = create_doc(&creator, chat, "Rollout checklist");
        let (_, create) = world.behind(pid, request).await;
        match meanwhile {
            Meanwhile::CreatorRemoved => {
                let roster = "DELETE FROM conversation_members \
                              WHERE conversation_id = $1 AND user_id = $2";
                assert_eq!(exec(&mut holder, roster, &[chat, creator.id]).await, 1);
                let tuple = "DELETE FROM permission_tuples WHERE object_type = 'conversation' \
                             AND object_id = $1 AND subject_id = $2";
                exec(&mut holder, tuple, &[chat, creator.id]).await;
            }
            Meanwhile::ChatArchived => {
                let archive = "UPDATE conversations SET archived_at = now(), archived_by = $2 \
                               WHERE id = $1";
                exec(&mut holder, archive, &[chat, world.owner.id]).await;
            }
        }
        commit(holder).await;

        let (got, body) = create.await.unwrap();
        assert_eq!((got, body["error"]["code"].as_str()), (status, Some(code)));
        assert_nothing_created(&world, chat).await;
        world.finish().await;
    }
}

#[tokio::test]
async fn a_create_that_waits_on_its_creators_membership_judges_it_again() {
    let deactivate = "UPDATE org_members SET deactivated_at = now() \
                      WHERE org_id = $1 AND user_id = $2";
    let demote = "UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2";
    // What commits meanwhile, and whether the request repeats one that already went through.
    for (change, replay) in [(deactivate, false), (demote, false), (deactivate, true)] {
        let world = World::new().await;
        let creator = world.member("dimas").await;
        let chat = world.channel(&world.owner, "Rollout", &[&creator]).await;
        let request = || create_doc(&creator, chat, "Rollout checklist").keyed("rollout-1");
        if replay {
            world.ok(request(), StatusCode::CREATED).await;
        }
        let (mut holder, pid) = world.holder().await;
        let ids = [world.org_id, creator.id];
        assert_eq!(exec(&mut holder, change, &ids).await, 1);
        let (_, create) = world.behind(pid, request()).await;
        commit(holder).await;

        let (got, body) = create.await.unwrap();
        let refused = (StatusCode::FORBIDDEN, Some("permission_denied"));
        assert_eq!((got, body["error"]["code"].as_str()), refused, "{change}");
        if !replay {
            assert_nothing_created(&world, chat).await;
        }
        world.finish().await;
    }
}

#[tokio::test]
async fn a_leave_waits_for_the_write_of_a_member_who_only_has_the_chat() {
    #[derive(Debug, Clone, Copy)]
    enum Chore {
        Comment,
        ImagePaste,
        Duplicate,
    }
    for chore in [Chore::Comment, Chore::ImagePaste, Chore::Duplicate] {
        let world = World::new().await;
        let writer = world.member("sari").await;
        let chat = world.channel(&world.owner, "Site crew", &[&writer]).await;
        let doc = world.doc_from(&world.owner, chat, "Site report").await;
        // The write stops here, after it has judged the writer under the access locks.
        let (table, request) = match chore {
            Chore::Comment => (
                "LOCK TABLE doc_comments IN EXCLUSIVE MODE",
                comment(&writer, doc),
            ),
            Chore::ImagePaste => {
                let source = world.asset(&writer, "doc", "Site photos").await;
                let blob = world.registered_image(source, world.owner.id).await;
                let uri = format!("/v1/workspace/assets/{doc}/images");
                let body = json!({ "blobId": blob, "sourceAssetId": source });
                (
                    "LOCK TABLE workspace_asset_images IN EXCLUSIVE MODE",
                    call(&writer, "POST", uri, Some(body)),
                )
            }
            Chore::Duplicate => {
                let uri = format!("/v1/workspace/assets/{doc}/duplicate");
                (
                    "LOCK TABLE audit_logs IN EXCLUSIVE MODE",
                    call(&writer, "POST", uri, Some(json!({}))),
                )
            }
        };
        let (mut holder, pid) = world.holder().await;
        exec(&mut holder, table, &[]).await;
        let (write_pid, written) = world.behind(pid, request).await;
        let uri = format!("/v1/conversations/{chat}/leave");
        let (_, leave) = world
            .behind(write_pid, call(&writer, "POST", uri, None))
            .await;
        commit(holder).await;

        let (status, body) = written.await.unwrap();
        assert_eq!(status, StatusCode::CREATED, "{chore:?}: {body}");
        assert_eq!(leave.await.unwrap().0, StatusCode::NO_CONTENT, "{chore:?}");
        let uri = format!("/v1/workspace/assets/{doc}");
        let read = call(&writer, "GET", uri, None);
        world.ok(read, StatusCode::NOT_FOUND).await;
        world.finish().await;
    }
}

#[tokio::test]
async fn a_deactivation_handing_over_two_chats_and_a_write_by_a_member_of_both_do_not_deadlock() {
    let world = World::new().await;
    let lead = world.member("lead").await;
    let extra = world.member("bima").await;
    let writer = world.member("sari").await;
    let first = world.channel(&lead, "Launch crew", &[&writer]).await;
    let second = world.channel(&lead, "Launch vendors", &[&extra]).await;
    let uri = format!("/v1/conversations/{second}/members");
    let add = call(&lead, "POST", uri, Some(json!({ "userIds": [writer.id] })));
    let (status, body) = world.send(add).await;
    assert!(status.is_success(), "{status}: {body}");
    let doc = world.doc_from(&lead, first, "Launch plan").await;
    // The second chat holds the same Doc, so the write locks the writer's row in both.
    let grant = "INSERT INTO workspace_asset_grants (id, org_id, asset_id, subject_type, \
                 subject_id, role, granted_by) \
                 SELECT gen_random_uuid(), org_id, asset_id, 'conversation', $2, role, granted_by \
                 FROM workspace_asset_grants WHERE subject_id = $1";
    assert_eq!(world.exec(grant, &[first, second]).await, 1);
    let tuples = "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, \
                  subject_type, subject_id, subject_relation) \
                  SELECT gen_random_uuid(), org_id, object_type, object_id, relation, \
                  subject_type, $2, subject_relation \
                  FROM permission_tuples WHERE object_type = 'asset' AND subject_id = $1";
    assert_eq!(world.exec(tuples, &[first, second]).await, 3);

    // The hand-over locks the first roster, then waits in the second before the writer's row.
    let (mut holder, pid) = world.holder().await;
    let row = "SELECT 1 FROM conversation_members \
               WHERE conversation_id = $1 AND user_id = $2 FOR UPDATE";
    exec(&mut holder, row, &[second, extra.id]).await;
    let uri = format!("/v1/admin/users/{}/deactivate", lead.id);
    let (deactivate_pid, deactivate) = world
        .behind(pid, call(&world.owner, "POST", uri, None))
        .await;
    let (_, write) = world.behind(deactivate_pid, comment(&writer, doc)).await;
    commit(holder).await;

    let (status, body) = deactivate.await.unwrap();
    assert!(status.is_success(), "{status}: {body}");
    let (status, body) = write.await.unwrap();
    assert_eq!(status, StatusCode::CREATED, "{body}");
    world.finish().await;
}

/// The people the handler frames for the pending outbox rows of `event` about `asset`.
async fn framed(
    world: &World,
    handler: &dyn OutboxAggregateHandler,
    event: &str,
    asset: Uuid,
) -> Vec<Uuid> {
    let rows = sqlx::query(
        "SELECT id, org_id, aggregate_type, aggregate_id, payload FROM outbox_events \
         WHERE event_type = $1 AND (aggregate_id = $2 OR payload->>'objectId' = $2::text \
         OR payload->>'assetId' = $2::text)",
    )
    .bind(event)
    .bind(asset)
    .fetch_all(&world.pool)
    .await
    .unwrap();
    assert!(!rows.is_empty(), "no {event} row for the asset");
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

#[tokio::test]
async fn a_guest_of_the_chat_is_never_told_that_the_doc_was_trashed_or_unshared() {
    let world = World::new().await;
    let member = world.member("sari").await;
    let guest = world.person("vendor", OrgRole::Guest).await;
    let chat = world
        .channel(&world.owner, "Vendor review", &[&member, &guest])
        .await;
    let doc = world.doc_from(&world.owner, chat, "Vendor notes").await;

    let uri = format!("/v1/workspace/assets/{doc}/trash");
    let trash = call(&world.owner, "POST", uri, None);
    world.ok(trash, StatusCode::OK).await;
    let told = framed(&world, &AssetTrashedHandler, "asset.trashed", doc).await;
    assert!(told.contains(&member.id), "the member is told");
    assert!(!told.contains(&guest.id), "the guest is not");
    let uri = format!("/v1/workspace/assets/{doc}/restore");
    let restore = call(&world.owner, "POST", uri, None);
    world.ok(restore, StatusCode::OK).await;

    let uri = format!("/v1/workspace/assets/{doc}/grants");
    let list = call(&world.owner, "GET", uri.clone(), None);
    let grant = id_of(&world.ok(list, StatusCode::OK).await["data"][0]["id"]);
    for role in ["commenter", "editor"] {
        let body = json!({ "role": role });
        let patch = call(&world.owner, "PATCH", format!("{uri}/{grant}"), Some(body));
        world.ok(patch, StatusCode::OK).await;
    }
    let shared = "SELECT count(*) FROM outbox_events \
                  WHERE event_type = 'workspace.asset_shared' AND org_id = $1";
    assert_eq!(
        world.count(shared, world.org_id).await,
        0,
        "a chat is not notified"
    );
    let remove = call(&world.owner, "DELETE", format!("{uri}/{grant}"), None);
    world.ok(remove, StatusCode::NO_CONTENT).await;
    let told = framed(&world, &PermissionRevokedHandler, "permission.revoked", doc).await;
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
    let doc = world.doc_from(&world.owner, chat, "Vendor notes").await;

    let perm = PgPermissionService::new(world.pool.clone());
    let org = OrgId::new(world.org_id).unwrap();
    let viewer = Relation::new("viewer").unwrap();
    let asset = ObjectType::new("asset").unwrap();
    let in_chat = Relation::new("member").unwrap();
    let chats = ObjectType::new("conversation").unwrap();
    // Whether they see the Doc, and whether they are in the chat.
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
        assert_eq!(full.contains(&doc), sees, "{kind:?}");
        assert_eq!(shallow, full, "{kind:?}");
        let full = perm.list_objects(org, &subject, &in_chat, &chats);
        let shallow = perm.list_objects_shallow(org, &subject, &in_chat, &chats);
        let (full, shallow) = (full.await.unwrap(), shallow.await.unwrap());
        assert_eq!(full.contains(&chat), is_in, "{kind:?}");
        assert_eq!(shallow, full, "{kind:?}");
    }
    world.finish().await;
}

/// The number of SQL statements one read of the Doc runs, after a first read has warmed up.
async fn statements(world: &World, who: &Person, doc: Uuid) -> usize {
    let read = || call(who, "GET", format!("/v1/workspace/assets/{doc}"), None);
    world.ok(read(), StatusCode::OK).await;
    // `World` installs the binary's subscriber; the test runtime has one thread.
    let (body, text) = logged(world.ok(read(), StatusCode::OK)).await;
    assert_eq!(body["access"]["role"], "editor");
    let count = text.matches("sqlx::query").count();
    assert!(count > 0, "no statement was logged");
    count
}

#[tokio::test]
async fn reading_the_role_costs_the_same_statements_in_one_chat_and_in_thirty() {
    let world = World::new().await;
    let member = world.member("sari").await;
    let chat = world.channel(&world.owner, "Site crew", &[&member]).await;
    let doc = world.doc_from(&world.owner, chat, "Site report").await;
    let in_one = statements(&world, &member, doc).await;
    for n in 0..30 {
        let name = format!("Project room {n}");
        world.channel(&world.owner, &name, &[&member]).await;
    }
    assert_eq!(statements(&world, &member, doc).await, in_one);
    world.finish().await;
}

#[tokio::test]
async fn a_title_of_255_characters_makes_an_empty_doc_and_a_card_that_fits() {
    let world = World::new().await;
    let member = world.member("sari").await;
    let chat = world.channel(&world.owner, "Site crew", &[&member]).await;
    let say = call(
        &member,
        "POST",
        format!("/v1/conversations/{chat}/messages"),
        Some(json!({ "body": "The crane arrives on Monday" })),
    );
    let mut say = say.request();
    let id_header = "idempotency-key";
    say.headers_mut()
        .insert(id_header, "crane-note-1".parse().unwrap());
    let sent = tower::ServiceExt::oneshot(world.app.clone(), say)
        .await
        .unwrap();
    assert_eq!(sent.status(), StatusCode::CREATED);

    let title = "é".repeat(255);
    let doc = world.doc_from(&member, chat, &title).await;
    let uri = format!("/v1/conversations/{chat}/messages");
    let page = world
        .ok(call(&member, "GET", uri, None), StatusCode::OK)
        .await;
    let card = page["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["kind"] == "card")
        .expect("the card message");
    let expected = format!("{}…", "é".repeat(199));
    assert_eq!(card["card"]["title"].as_str(), Some(expected.as_str()));
    // No message is copied into the document.
    let updates = "SELECT count(*) FROM crdt_updates WHERE asset_id = $1";
    assert_eq!(world.count(updates, doc).await, 0);
    world.finish().await;
}

#[tokio::test]
async fn a_grant_of_an_unknown_subject_type_is_left_out_and_fails_nothing() {
    let world = World::new().await;
    let reader = world.member("sari").await;
    let doc = world.asset(&world.owner, "doc", "Site report").await;
    let uri = format!("/v1/workspace/assets/{doc}/grants");
    let body = json!({ "email": "sari@acme.test", "role": "viewer" });
    let share = call(&world.owner, "POST", uri.clone(), Some(body));
    world.ok(share, StatusCode::CREATED).await;
    let unchecked = "ALTER TABLE workspace_asset_grants \
                DROP CONSTRAINT ck_workspace_asset_grants_subject_type";
    world.exec(unchecked, &[]).await;
    let insert = "INSERT INTO workspace_asset_grants (id, org_id, asset_id, subject_type, \
                  subject_id, role) VALUES (gen_random_uuid(), $1, $2, 'mailing_list', $3, 'editor')";
    world
        .exec(insert, &[world.org_id, doc, Uuid::now_v7()])
        .await;

    let list = call(&world.owner, "GET", uri, None);
    let listed = world.ok(list, StatusCode::OK).await;
    let kinds: Vec<&str> = listed["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["subject"]["type"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["user"]);
    let asset = format!("/v1/workspace/assets/{doc}");
    for who in [&world.owner, &reader] {
        let read = call(who, "GET", asset.clone(), None);
        world.ok(read, StatusCode::OK).await;
    }
    world
        .ok(comment(&world.owner, doc), StatusCode::CREATED)
        .await;
    world.finish().await;
}

/// What a removal writes, on the connection that holds a request.
async fn remove_from_chat(holder: &mut PgConnection, chat: Uuid, user: Uuid) {
    let roster = "DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2";
    assert_eq!(exec(holder, roster, &[chat, user]).await, 1);
    let tuple = "DELETE FROM permission_tuples WHERE object_type = 'conversation' \
                 AND object_id = $1 AND subject_id = $2";
    assert_eq!(exec(holder, tuple, &[chat, user]).await, 1);
}

#[tokio::test]
async fn a_read_under_way_while_its_reader_is_removed_shows_nothing_that_came_after() {
    for listed in [true, false] {
        let world = World::new().await;
        let reader = world.member("sari").await;
        let chat = world.channel(&world.owner, "Site crew", &[&reader]).await;
        let shared = world.doc_from(&world.owner, chat, "Site report").await;
        let private = world.asset(&world.owner, "doc", "Budget").await;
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

#[tokio::test]
async fn a_repeat_that_waits_while_its_creator_is_removed_from_the_chat_is_not_found() {
    let world = World::new().await;
    let creator = world.member("dimas").await;
    let chat = world.channel(&world.owner, "Rollout", &[&creator]).await;
    let request = || create_doc(&creator, chat, "Rollout checklist").keyed("rollout-1");
    world.ok(request(), StatusCode::CREATED).await;
    let (mut holder, pid) = world.holder().await;
    let row = "SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2 FOR UPDATE";
    exec(&mut holder, row, &[world.org_id, creator.id]).await;
    let (_, repeat) = world.behind(pid, request()).await;
    remove_from_chat(&mut holder, chat, creator.id).await;
    commit(holder).await;

    let (status, body) = repeat.await.unwrap();
    let refused = (StatusCode::NOT_FOUND, Some("not_found"));
    assert_eq!((status, body["error"]["code"].as_str()), refused, "{body}");
    world.finish().await;
}

#[tokio::test]
async fn two_identical_creates_at_once_make_one_doc_one_grant_and_one_card() {
    let world = World::new().await;
    let creator = world.member("dimas").await;
    let chat = world.channel(&world.owner, "Rollout", &[&creator]).await;
    let request = || create_doc(&creator, chat, "Rollout checklist").keyed("rollout-1");
    // The first stops at the chat counter with the key claimed; the second stops at the key.
    let (mut holder, pid) = world.holder().await;
    let lock = "SELECT 1 FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE";
    exec(&mut holder, lock, &[chat]).await;
    let (first_pid, first) = world.behind(pid, request()).await;
    let (_, second) = world.behind(first_pid, request()).await;
    commit(holder).await;

    let (first, second) = (first.await.unwrap(), second.await.unwrap());
    let created = (StatusCode::CREATED, StatusCode::CREATED);
    assert_eq!((first.0, second.0), created, "{} {}", first.1, second.1);
    assert_eq!(first.1["asset"]["id"], second.1["asset"]["id"]);
    let one_each = [
        "SELECT count(*) FROM workspace_assets WHERE title = 'Rollout checklist' AND org_id = $1",
        "SELECT count(*) FROM workspace_asset_grants WHERE org_id = $1",
    ];
    for sql in one_each {
        assert_eq!(world.count(sql, world.org_id).await, 1, "{sql}");
    }
    let cards = "SELECT count(*) FROM messages WHERE conversation_id = $1 AND kind = 'card'";
    assert_eq!(world.count(cards, chat).await, 1);
    world.finish().await;
}
