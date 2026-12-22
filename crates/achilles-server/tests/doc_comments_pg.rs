#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Docs comments against PostgreSQL through the in-process router: replies and deletes against
//! each other, creates that wait behind a writer of their access, cascades, audit rows and event
//! payloads. Written before the build; do not edit to make a test pass. Needs `--features pg-tests`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "doc_comments_pg/support.rs"]
mod support;

use std::time::{Duration, Instant};

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgConnection;
use support::{
    BODY_MARKER, Call, Person, QUOTE_MARKER, Thread, World, call, candidates_uri, comment_uri,
    error_code, id_of, mentions_uri, replies_uri, reply_body, thread_body, thread_uri, threads_uri,
};
use uuid::Uuid;

async fn exec(conn: &mut PgConnection, sql: &'static str, ids: &[Uuid]) {
    let mut query = sqlx::query(sql);
    for id in ids {
        query = query.bind(*id);
    }
    query.execute(conn).await.unwrap();
}

async fn lock_thread(conn: &mut PgConnection, thread: Uuid) {
    let sql = "SELECT id FROM doc_comment_threads WHERE id = $1 FOR UPDATE";
    exec(conn, sql, &[thread]).await;
}

/// An owner's document with one thread the owner wrote, and a member who may comment on it.
struct Shared {
    world: World,
    member: Person,
    asset: Uuid,
    thread: Thread,
}

async fn shared() -> Shared {
    let world = World::new().await;
    let member = world.member("mira@acme.test").await;
    let asset = world.doc(None).await;
    world.grant(asset, "mira@acme.test", "commenter").await;
    let thread = world.thread(&world.owner, asset, &[]).await;
    Shared {
        world,
        member,
        asset,
        thread,
    }
}

#[tokio::test]
async fn a_reply_waits_for_a_resolve_and_reopens_the_thread() {
    let s = shared().await;
    let mut writer = s.world.writer().await;
    lock_thread(&mut writer, s.thread.id).await;
    exec(
        &mut writer,
        "UPDATE doc_comment_threads SET resolved_at = now(), resolved_by = $2, updated_at = now() \
         WHERE id = $1",
        &[s.thread.id, s.world.owner.id],
    )
    .await;

    let uri = replies_uri(s.asset, s.thread.id);
    let reply = call(&s.member, "POST", uri, Some(reply_body()));
    let (status, body) = s.world.behind(writer, reply).await;

    assert_eq!(status, StatusCode::CREATED, "{body}");
    let uri = thread_uri(s.asset, s.thread.id);
    let thread = s
        .world
        .ok(call(&s.member, "GET", uri, None), StatusCode::OK)
        .await;
    assert_eq!(thread["isResolved"], false, "{thread}");
    assert_eq!(thread["resolvedBy"], Value::Null, "{thread}");
    s.world.finish().await;
}

#[tokio::test]
async fn a_reply_that_waits_for_a_root_delete_is_not_found_and_writes_nothing() {
    let s = shared().await;
    let events = s.world.payloads("doc.comment_created").await.len();
    let mut writer = s.world.writer().await;
    lock_thread(&mut writer, s.thread.id).await;
    let sql = "DELETE FROM doc_comment_threads WHERE id = $1";
    exec(&mut writer, sql, &[s.thread.id]).await;

    let uri = replies_uri(s.asset, s.thread.id);
    let reply = call(&s.member, "POST", uri, Some(reply_body()));
    let (status, body) = s.world.behind(writer, reply).await;

    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(error_code(&body), "not_found");
    assert_eq!(s.world.comments_of(s.asset).await, 0);
    assert_eq!(s.world.payloads("doc.comment_created").await.len(), events);
    s.world.finish().await;
}

#[tokio::test]
async fn a_root_delete_waits_for_a_reply_and_removes_it_too() {
    let s = shared().await;
    let late = Uuid::now_v7();
    let mut writer = s.world.writer().await;
    lock_thread(&mut writer, s.thread.id).await;
    exec(
        &mut writer,
        "INSERT INTO doc_comments (id, org_id, asset_id, thread_id, is_root, author_id, body) \
         VALUES ($1, $2, $3, $4, false, $5, 'late')",
        &[late, s.world.org_id, s.asset, s.thread.id, s.member.id],
    )
    .await;

    let uri = comment_uri(s.asset, s.thread.root_id);
    let delete = call(&s.world.owner, "DELETE", uri, None);
    let (status, body) = s.world.behind(writer, delete).await;

    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    assert_eq!(s.world.threads_of(s.asset).await, 0);
    assert_eq!(s.world.comments_of(s.asset).await, 0);
    let deleted = s.world.payloads("doc.comment_deleted").await.concat();
    assert!(deleted.contains(&late.to_string()), "{deleted}");
    assert!(deleted.contains(&s.thread.root_id.to_string()), "{deleted}");
    s.world.finish().await;
}

#[tokio::test]
async fn an_edit_or_delete_of_a_reply_that_waits_for_a_root_delete_is_not_found() {
    for method in ["PATCH", "DELETE"] {
        let s = shared().await;
        let reply = s.world.reply(&s.member, s.asset, s.thread.id).await;
        let mut writer = s.world.writer().await;
        lock_thread(&mut writer, s.thread.id).await;
        let sql = "DELETE FROM doc_comment_threads WHERE id = $1";
        exec(&mut writer, sql, &[s.thread.id]).await;

        let body = (method == "PATCH").then(|| json!({ "body": "too late" }));
        let request = call(&s.member, method, comment_uri(s.asset, reply), body);
        let (status, body) = s.world.behind(writer, request).await;

        assert_eq!(status, StatusCode::NOT_FOUND, "{method}: {body}");
        assert_eq!(error_code(&body), "not_found", "{method}");
        s.world.finish().await;
    }
}

/// The two creates of a comment.
#[derive(Clone, Copy, Debug)]
enum Create {
    Thread,
    Reply,
}

impl Create {
    fn call(self, s: &Shared) -> Call {
        match self {
            Self::Thread => call(
                &s.member,
                "POST",
                threads_uri(s.asset),
                Some(thread_body(&[])),
            ),
            Self::Reply => call(
                &s.member,
                "POST",
                replies_uri(s.asset, s.thread.id),
                Some(reply_body()),
            ),
        }
    }
}

/// Runs `create` behind `writer`, requires the refusal and that nothing was written.
async fn refused(s: Shared, create: Create, writer: PgConnection, status: StatusCode, code: &str) {
    let (got, body) = s.world.behind(writer, create.call(&s)).await;
    assert_eq!(got, status, "{create:?}: {body}");
    assert_eq!(error_code(&body), code, "{create:?}");
    assert_eq!(s.world.threads_of(s.asset).await, 1, "{create:?}");
    assert_eq!(s.world.comments_of(s.asset).await, 1, "{create:?}");
    s.world.finish().await;
}

/// The locks and rows of `delete_grant`: the asset row `FOR UPDATE`, then the tuple and the grant.
async fn delete_grant(writer: &mut PgConnection, asset: Uuid, user: Uuid) {
    let lock = "SELECT id FROM workspace_assets WHERE id = $1 FOR UPDATE";
    exec(writer, lock, &[asset]).await;
    exec(
        writer,
        "DELETE FROM permission_tuples \
         WHERE object_type = 'asset' AND object_id = $1 AND subject_id = $2",
        &[asset, user],
    )
    .await;
    exec(
        writer,
        "DELETE FROM workspace_asset_grants WHERE asset_id = $1 AND subject_id = $2",
        &[asset, user],
    )
    .await;
}

#[tokio::test]
async fn a_create_that_waits_for_a_grant_delete_is_not_found() {
    for create in [Create::Thread, Create::Reply] {
        let s = shared().await;
        let mut writer = s.world.writer().await;
        delete_grant(&mut writer, s.asset, s.member.id).await;
        refused(s, create, writer, StatusCode::NOT_FOUND, "not_found").await;
    }
}

#[tokio::test]
async fn a_create_that_waits_for_a_space_member_removal_is_not_found() {
    for create in [Create::Thread, Create::Reply] {
        let world = World::new().await;
        let member = world.member("mira@acme.test").await;
        let space = json!({ "name": "Launch", "visibility": "private", "defaultAccess": "edit" });
        let uri = "/v1/workspace/spaces".to_owned();
        let space = world
            .ok(
                call(&world.owner, "POST", uri, Some(space)),
                StatusCode::CREATED,
            )
            .await;
        let space = id_of(&space);
        let uri = format!("/v1/workspace/spaces/{space}/members/{}", member.id);
        let put = call(&world.owner, "PUT", uri, Some(json!({ "role": "member" })));
        let (status, body) = world.send(put).await;
        assert!(status.is_success(), "{status} {body}");
        let asset = world.doc(Some(space)).await;
        let thread = world.thread(&world.owner, asset, &[]).await;
        let s = Shared {
            world,
            member,
            asset,
            thread,
        };

        let mut writer = s.world.writer().await;
        let lock = "SELECT id FROM workspace_spaces WHERE id = $1 FOR UPDATE";
        exec(&mut writer, lock, &[space]).await;
        exec(
            &mut writer,
            "DELETE FROM permission_tuples \
             WHERE object_type = 'space' AND object_id = $1 AND subject_id = $2",
            &[space, s.member.id],
        )
        .await;
        exec(
            &mut writer,
            "DELETE FROM workspace_space_members WHERE space_id = $1 AND user_id = $2",
            &[space, s.member.id],
        )
        .await;
        refused(s, create, writer, StatusCode::NOT_FOUND, "not_found").await;
    }
}

#[tokio::test]
async fn a_create_that_waits_for_a_deactivation_is_permission_denied() {
    for create in [Create::Thread, Create::Reply] {
        let s = shared().await;
        let mut writer = s.world.writer().await;
        exec(
            &mut writer,
            "UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2",
            &[s.world.org_id, s.member.id],
        )
        .await;
        let status = StatusCode::FORBIDDEN;
        refused(s, create, writer, status, "permission_denied").await;
    }
}

#[tokio::test]
async fn a_create_that_waits_for_a_trash_is_asset_trashed() {
    for create in [Create::Thread, Create::Reply] {
        let s = shared().await;
        let mut writer = s.world.writer().await;
        let lock = "SELECT id FROM workspace_assets WHERE id = $1 FOR UPDATE";
        exec(&mut writer, lock, &[s.asset]).await;
        exec(
            &mut writer,
            "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' \
             WHERE id = $1",
            &[s.asset],
        )
        .await;
        refused(s, create, writer, StatusCode::CONFLICT, "asset_trashed").await;
    }
}

#[tokio::test]
async fn deleting_the_organization_removes_its_comments() {
    let s = shared().await;
    s.world.reply(&s.member, s.asset, s.thread.id).await;
    let sql = "DELETE FROM organizations WHERE id = $1";
    sqlx::query(sql)
        .bind(s.world.org_id)
        .execute(&s.world.db.pool)
        .await
        .unwrap();
    assert_eq!(s.world.threads_of(s.asset).await, 0);
    assert_eq!(s.world.comments_of(s.asset).await, 0);
    s.world.finish().await;
}

#[tokio::test]
async fn purging_the_document_removes_its_comments() {
    let s = shared().await;
    s.world.reply(&s.member, s.asset, s.thread.id).await;
    let uri = format!("/v1/workspace/assets/{}", s.asset);
    let trash = call(&s.world.owner, "POST", format!("{uri}/trash"), None);
    s.world.ok(trash, StatusCode::OK).await;
    assert_eq!(s.world.comments_of(s.asset).await, 2, "trash keeps them");
    let purge = call(&s.world.owner, "DELETE", uri, None);
    s.world.ok(purge, StatusCode::NO_CONTENT).await;
    assert_eq!(s.world.threads_of(s.asset).await, 0);
    assert_eq!(s.world.comments_of(s.asset).await, 0);
    s.world.finish().await;
}

async fn audit_rows(world: &World, action: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT row_to_json(a)::text FROM audit_logs a WHERE org_id = $1 AND action = $2 ORDER BY id",
    )
    .bind(world.org_id)
    .bind(action)
    .fetch_all(&world.db.pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn each_delete_writes_one_audit_row_with_the_ids_and_the_author() {
    let s = shared().await;
    let reply = s.world.reply(&s.member, s.asset, s.thread.id).await;
    // The owner removes another person's reply, then their own thread.
    let delete = call(&s.world.owner, "DELETE", comment_uri(s.asset, reply), None);
    s.world.ok(delete, StatusCode::NO_CONTENT).await;
    let uri = comment_uri(s.asset, s.thread.root_id);
    let delete = call(&s.world.owner, "DELETE", uri, None);
    s.world.ok(delete, StatusCode::NO_CONTENT).await;

    let comment = audit_rows(&s.world, "docs.comment_deleted").await;
    assert_eq!(comment.len(), 1, "{comment:?}");
    for id in [reply, s.member.id, s.world.owner.id] {
        assert!(comment[0].contains(&id.to_string()), "{id}: {comment:?}");
    }
    let thread = audit_rows(&s.world, "docs.comment_thread_deleted").await;
    assert_eq!(thread.len(), 1, "{thread:?}");
    assert!(thread[0].contains(&s.thread.id.to_string()), "{thread:?}");
    assert!(thread[0].contains(&s.world.owner.id.to_string()));
    for row in comment.iter().chain(&thread) {
        assert!(!row.contains(BODY_MARKER), "{row}");
        assert!(!row.contains(QUOTE_MARKER), "{row}");
    }
    s.world.finish().await;
}

#[tokio::test]
async fn no_comment_text_reaches_an_event_payload_or_the_audit_log() {
    let s = shared().await;
    let thread = s
        .world
        .thread(&s.world.owner, s.asset, &[s.member.id])
        .await;
    let reply = s.world.reply(&s.member, s.asset, thread.id).await;
    let edit =
        json!({ "body": format!("{BODY_MARKER} edited"), "mentionUserIds": [s.world.owner.id] });
    let edit = call(&s.member, "PATCH", comment_uri(s.asset, reply), Some(edit));
    s.world.ok(edit, StatusCode::OK).await;
    let uri = mentions_uri(s.asset);
    let mention = json!({ "userIds": [s.member.id] });
    let mention = call(&s.world.owner, "POST", uri, Some(mention));
    s.world.ok(mention, StatusCode::NO_CONTENT).await;
    let uri = comment_uri(s.asset, thread.root_id);
    let delete = call(&s.world.owner, "DELETE", uri, None);
    s.world.ok(delete, StatusCode::NO_CONTENT).await;

    for event_type in [
        "doc.comment_created",
        "doc.comment_mentioned",
        "doc.comment_deleted",
        "doc.mentioned",
    ] {
        let payloads = s.world.payloads(event_type).await;
        assert!(!payloads.is_empty(), "no {event_type} event");
    }
    for table in [
        "SELECT count(*) FROM outbox_events t WHERE org_id = $1 AND row_to_json(t)::text LIKE '%marker-%'",
        "SELECT count(*) FROM audit_logs t WHERE org_id = $1 AND row_to_json(t)::text LIKE '%marker-%'",
    ] {
        assert_eq!(s.world.count(table, s.world.org_id).await, 0, "{table}");
    }
    s.world.finish().await;
}

/// Returns once PostgreSQL reports a backend waiting behind `writer`.
async fn until_blocked_by(world: &World, writer: &mut PgConnection) {
    let writer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(writer)
        .await
        .unwrap();
    // Under the request's 5 s lock wait.
    let deadline = Instant::now() + Duration::from_secs(4);
    let sql =
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)))";
    while !sqlx::query_scalar::<_, bool>(sql)
        .bind(writer_pid)
        .fetch_one(&world.db.pool)
        .await
        .unwrap()
    {
        assert!(Instant::now() < deadline, "the read never waited");
    }
}

const LOCK_THREADS: &str = "LOCK TABLE doc_comment_threads IN ACCESS EXCLUSIVE MODE";
const LOCK_COMMENTS: &str = "LOCK TABLE doc_comments IN ACCESS EXCLUSIVE MODE";

/// One statement and its ids, as `exec` takes them.
type Write<'a> = (&'static str, &'a [Uuid]);

/// Sends `reader`'s GET while a second connection holds `lock`, so the read judges their access and
/// then waits. That connection removes their grant, runs `writes` and commits.
async fn read_past_a_revoke(
    s: &Shared,
    reader: &Person,
    uri: String,
    lock: &'static str,
    writes: &[Write<'_>],
) -> (StatusCode, Value) {
    let mut writer = s.world.writer().await;
    exec(&mut writer, lock, &[]).await;
    let read = s.world.send(call(reader, "GET", uri, None));
    let revoke_then_write = async {
        until_blocked_by(&s.world, &mut writer).await;
        delete_grant(&mut writer, s.asset, reader.id).await;
        for &(sql, ids) in writes {
            exec(&mut writer, sql, ids).await;
        }
        sqlx::query("COMMIT").execute(&mut writer).await.unwrap();
    };
    let (answer, ()) = tokio::join!(read, revoke_then_write);
    answer
}

#[tokio::test]
async fn a_read_held_past_its_access_check_returns_nothing_written_after_a_revoke() {
    for replies in [false, true] {
        let s = shared().await;
        let (org, asset, owner) = (s.world.org_id, s.asset, s.world.owner.id);
        let thread = if replies { s.thread.id } else { Uuid::now_v7() };
        let thread_ids = [thread, org, asset, owner];
        let comment_ids = [Uuid::now_v7(), org, asset, thread, owner];
        let mut writes: Vec<Write> = Vec::new();
        if !replies {
            writes.push((
                "INSERT INTO doc_comment_threads (id, org_id, asset_id, anchor_start, \
                 anchor_end, generation, quoted_text, created_by) \
                 VALUES ($1, $2, $3, '\\x00010000', '\\x00010000', 1, 'late quote', $4)",
                &thread_ids,
            ));
        }
        writes.push((
            if replies {
                "INSERT INTO doc_comments (id, org_id, asset_id, thread_id, is_root, author_id, \
                 body) VALUES ($1, $2, $3, $4, false, $5, 'written after the revoke')"
            } else {
                "INSERT INTO doc_comments (id, org_id, asset_id, thread_id, is_root, author_id, \
                 body) VALUES ($1, $2, $3, $4, true, $5, 'written after the revoke')"
            },
            &comment_ids,
        ));
        let uri = if replies {
            replies_uri(s.asset, s.thread.id)
        } else {
            threads_uri(s.asset)
        };
        let (status, body) = read_past_a_revoke(&s, &s.member, uri, LOCK_THREADS, &writes).await;

        assert_eq!(status, StatusCode::OK, "replies {replies}: {body}");
        let text = body.to_string();
        assert!(text.contains(BODY_MARKER), "replies {replies}: {text}");
        assert!(
            !text.contains("after the revoke"),
            "replies {replies}: {text}"
        );
        s.world.finish().await;
    }
}

/// Edits the root comment while a read of it is held past a revoke, and requires the old body at
/// `body_at` in the answer.
async fn keeps_the_old_root_body(s: Shared, uri: String, lock: &'static str, body_at: &str) {
    let ids = [s.thread.root_id];
    let sql = "UPDATE doc_comments SET body = 'edited after the revoke' WHERE id = $1";
    let (status, body) = read_past_a_revoke(&s, &s.member, uri, lock, &[(sql, &ids)]).await;

    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body.pointer(body_at), Some(&json!(BODY_MARKER)), "{body}");
    s.world.finish().await;
}

#[tokio::test]
async fn a_thread_read_held_past_a_revoke_returns_the_old_root_body() {
    let s = shared().await;
    let uri = thread_uri(s.asset, s.thread.id);
    keeps_the_old_root_body(s, uri, LOCK_THREADS, "/rootComment/body").await;
}

#[tokio::test]
async fn a_comment_read_held_past_a_revoke_returns_the_old_body() {
    let s = shared().await;
    let uri = comment_uri(s.asset, s.thread.root_id);
    keeps_the_old_root_body(s, uri, LOCK_COMMENTS, "/body").await;
}

#[tokio::test]
async fn a_guests_candidates_held_past_a_revoke_omit_a_later_first_comment() {
    let s = shared().await;
    let guest = s.world.guest("gale@client.test").await;
    s.world
        .grant(s.asset, "gale@client.test", "commenter")
        .await;
    let ids = [
        Uuid::now_v7(),
        s.world.org_id,
        s.asset,
        s.thread.id,
        s.member.id,
    ];
    let sql = "INSERT INTO doc_comments (id, org_id, asset_id, thread_id, is_root, author_id, body) \
               VALUES ($1, $2, $3, $4, false, $5, 'first, after the revoke')";

    // `doc_comments`: a guest's candidate query reads it and judging access does not, so the read
    // waits only after its check.
    let uri = candidates_uri(s.asset);
    let (status, body) = read_past_a_revoke(&s, &guest, uri, LOCK_COMMENTS, &[(sql, &ids)]).await;

    assert_eq!(status, StatusCode::OK, "{body}");
    let found: Vec<Uuid> = body["data"].as_array().unwrap().iter().map(id_of).collect();
    assert_eq!(found, [s.world.owner.id], "{body}");
    s.world.finish().await;
}
