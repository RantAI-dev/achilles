//! The requests of the version list, restore and download, a file with a history to send them
//! against, and what their tests read back.

use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::rows::release;
use crate::world::{Call, Person, Reply, World, call, error_code, filled};

/// The byte sizes of versions 1, 2 and 3 of [`history`].
pub const SIZES: [usize; 3] = [1_000, 700, 300];

pub fn list(who: &Person, asset: Uuid, query: &str) -> Call {
    let uri = format!("/v1/workspace/assets/{asset}/versions{query}");
    call(who, "GET", uri, None)
}

pub fn restore(who: &Person, asset: Uuid, version: Uuid, expected: Uuid) -> Call {
    let uri = format!("/v1/workspace/assets/{asset}/versions/{version}/restore");
    let body = json!({ "expectedCurrentVersionId": expected });
    call(who, "POST", uri, Some(body))
}

pub fn download(who: &Person, asset: Uuid, version: Uuid, query: &str) -> Call {
    let uri = format!("/v1/workspace/assets/{asset}/versions/{version}/download{query}");
    call(who, "GET", uri, None)
}

pub fn expect(reply: &Reply, status: StatusCode, code: &str) {
    assert_eq!(
        (reply.0, error_code(&reply.1)),
        (status, code),
        "{}",
        reply.1
    );
}

/// The version numbers of a list answer, in its order.
pub fn listed(page: &Value) -> Vec<i64> {
    let data = page["data"].as_array().unwrap();
    data.iter()
        .map(|version| version["versionNumber"].as_i64().unwrap())
        .collect()
}

/// Both requests wait for the file's row, `first` in front; returns their answers.
pub async fn in_order(world: &World, asset: Uuid, first: Call, second: Call) -> (Reply, Reply) {
    let holder = world.holding_asset(asset).await;
    let first = world.spawn(first);
    world.queued(1, &first).await;
    let second = world.spawn(second);
    world.queued(2, &second).await;
    release(holder).await;
    (first.await.unwrap(), second.await.unwrap())
}

/// A file of the owner with `editor` on it, and the ids and blobs of its versions, oldest first.
pub struct History {
    pub world: World,
    pub asset: Uuid,
    pub editor: Person,
    pub grant: Uuid,
    pub versions: Vec<Uuid>,
    pub blobs: Vec<Uuid>,
}

/// `count` versions (at most 3) of [`SIZES`] bytes; the last one is current.
pub async fn history(count: usize, limit: u64) -> History {
    let world = World::new(limit).await;
    let (asset, _) = world.file(&filled(1, SIZES[0])).await;
    for (tag, size) in (2..).zip(SIZES.iter().take(count).skip(1)) {
        world
            .new_version(&world.owner, asset, &filled(tag, *size))
            .await;
    }
    let editor = world.member("editor@acme.test").await;
    let grant = world.grant(asset, &editor, "editor").await;
    let rows = world.versions(asset).await;
    History {
        asset,
        editor,
        grant,
        versions: rows.iter().map(|row| row.id).collect(),
        blobs: rows.iter().map(|row| row.blob_id).collect(),
        world,
    }
}

impl World {
    /// `(size_bytes, live, trashed)` of a blob's refs row.
    pub async fn ref_row(&self, blob: Uuid) -> (i64, i32, i32) {
        sqlx::query_as(
            "SELECT size_bytes, live_ref_count, trashed_ref_count \
             FROM workspace_blob_refs WHERE blob_id = $1",
        )
        .bind(blob)
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    /// The actor and metadata of every `workspace.file_version_restored` row of one file.
    pub async fn restore_audit(&self, asset: Uuid) -> Vec<(Option<Uuid>, Value)> {
        sqlx::query_as(
            "SELECT actor_id, metadata FROM audit_logs \
             WHERE action = 'workspace.file_version_restored' AND object_type = 'asset' \
             AND object_id = $1 ORDER BY created_at, id",
        )
        .bind(asset)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    /// Runs one statement that binds the id, as a test's own writer of rows.
    pub async fn set(&self, sql: &'static str, id: Uuid) {
        let done = sqlx::query(sql).bind(id).execute(&self.pool).await.unwrap();
        assert_eq!(done.rows_affected(), 1, "{sql}");
    }
}
