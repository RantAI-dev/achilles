#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Who reads a chat's name from an asset's grant list: only someone who is in the chat.
//! Needs `--features pg-tests`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "chat_grant_name_pg/support.rs"]
mod support;

use axum::http::StatusCode;
use serde_json::{Value, json};
use support::{World, call};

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
