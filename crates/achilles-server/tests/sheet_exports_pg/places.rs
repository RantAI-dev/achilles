//! What an export shares: the person's turn with the other formats, the job slots with the
//! imports, and the CSV with the import that reads it back.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtStore;
use achilles_office::jobs::NewImport;
use achilles_office::{OfficeFormat, OfficeImportService, OfficeWorker};
use achilles_perm::PgPermissionService;
use achilles_server::office::{OfficeImports, OfficeImportsParts, registered_importers};
use achilles_server::storage_boot::{quota_contributors, workspace_hooks_for_test};
use achilles_workspace::WorkspaceService;
use achilles_workspace::storage::PgBlobQuotaGuard;
use axum::http::{StatusCode, header};
use bytes::Bytes;
use uuid::Uuid;

use super::{BIN, BUDGET_CSV, Exports, Gate, refused, until};

const QUOTA: u64 = 1_000_000;

impl Exports {
    /// The import service of this server, on the places the exports use, running `child`.
    fn imports(&self, child: impl Into<PathBuf>) -> Arc<OfficeImports> {
        let pool = self.world.pool.clone();
        let perm = Arc::new(PgPermissionService::new(pool.clone()));
        let hooks = workspace_hooks_for_test(QUOTA, &quota_contributors()).unwrap();
        Arc::new(OfficeImports::new(OfficeImportsParts {
            pool: pool.clone(),
            quota_guard: Arc::new(PgBlobQuotaGuard::new(QUOTA, quota_contributors())),
            blobs: Arc::clone(&self.services.blobs),
            semaphore: Arc::clone(&self.places),
            importers: registered_importers(),
            child: Arc::new(OfficeWorker::with_program(child)),
            store: self.store.clone(),
            workspace: WorkspaceService::new(pool.clone(), perm, hooks),
            crdt: Arc::new(CrdtStore::new(pool)),
            document_limits: HashMap::from([(AssetKind::Sheet, 16_777_216)]),
        }))
    }

    /// A queued import of `csv`, uploaded by the owner.
    async fn queue(&self, csv: Bytes) {
        let (org, owner) = (self.world.org_id, self.world.owner.id);
        let blob = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, uploaded_by, \
             status, storage_key, uploaded_at, expires_at) \
             VALUES ($1, $2, $3, $4, 'text/csv', 'Office budget.csv', $5, 'ready', $6, now(), \
             now() + interval '1 hour')",
        )
        .bind(blob)
        .bind(org)
        .bind(vec![5_u8; 32])
        .bind(i64::try_from(csv.len()).unwrap())
        .bind(owner)
        .bind(format!("blobs/{blob}"))
        .execute(&self.world.pool)
        .await
        .unwrap();
        *self.store.source.lock().unwrap() = csv;
        OfficeImportService::new(
            self.world.pool.clone(),
            Arc::clone(&self.places),
            Arc::new(PgBlobQuotaGuard::new(QUOTA, quota_contributors())),
            Duration::from_secs(60),
        )
        .enqueue(&NewImport {
            org_id: org,
            created_by: owner,
            source_blob_id: blob,
            format: OfficeFormat::Csv,
            target_space_id: None,
            title: "Office budget copy".to_owned(),
            request_id: "req".to_owned(),
        })
        .await
        .unwrap();
    }
}

/// Runs the queued job to its end and returns the sheet it made.
async fn imported(imports: Arc<OfficeImports>) -> Uuid {
    let job = imports.run_next().await.expect("no job ran").unwrap();
    assert_eq!(job.status.as_str(), "succeeded", "{job:?}");
    job.result_asset_id.unwrap()
}

/// What a Word export holds is the same turn, so one begun here stands for it.
#[tokio::test]
async fn a_running_word_export_refuses_a_sheet_export_of_the_same_person() {
    let server = Exports::new(2, BIN).await;
    let asset = server.budget().await;
    let owner = &server.world.owner;
    let (other, _) = server.grant(asset, "vera", OrgRole::Member, "viewer").await;

    let word = server.services.begin_export(owner.id).await.unwrap();
    let answer = server.export(owner, asset).await;
    refused(&answer, StatusCode::TOO_MANY_REQUESTS, "rate_limited");
    assert!(answer.1.contains_key(header::RETRY_AFTER));
    let (status, _, body) = server.export(&other, asset).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    drop(word);
    let (status, _, body) = server.export(owner, asset).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    server.finish().await;
}

#[tokio::test]
async fn a_running_import_makes_an_export_wait() {
    let server = Exports::new(1, BIN).await;
    let asset = server.budget().await;
    let owner = &server.world.owner;
    let gate = Gate::new();
    let imports = server.imports(gate.0.join("child"));
    server.queue(Bytes::from_static(b"Item,Cost\n")).await;

    let running = tokio::spawn(imported(imports));
    until("the import child did not start", || gate.child().is_some()).await;
    let waited = server.export(owner, asset).await;
    refused(&waited, StatusCode::SERVICE_UNAVAILABLE, "unavailable");
    assert!(server.store.puts().is_empty());

    gate.open();
    running.await.unwrap();
    let (status, _, body) = server.export(owner, asset).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    server.finish().await;
}

#[tokio::test]
async fn a_running_export_makes_an_import_wait() {
    let (server, gate) = Exports::gated(1).await;
    let asset = server.budget().await;
    let imports = server.imports(BIN);
    server.queue(Bytes::from_static(b"Item,Cost\n")).await;

    let exported = server.start(&server.world.owner, asset);
    until("the export child did not start", || gate.child().is_some()).await;
    let early = Arc::clone(&imports).run_next().await;
    assert!(early.is_none(), "the import did not wait: {early:?}");

    gate.open();
    let (status, _, body) = exported.await.unwrap();
    assert_eq!(status, StatusCode::CREATED, "{body}");
    imported(imports).await;
    server.finish().await;
}

#[tokio::test]
async fn an_exported_csv_comes_in_again_with_the_same_cells() {
    let server = Exports::new(1, BIN).await;
    let asset = server.budget().await;
    let owner = &server.world.owner;
    let (status, _, body) = server.export(owner, asset).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    server.queue(server.store.puts()[0].bytes.clone()).await;
    let copy = imported(server.imports(BIN)).await;
    let (status, _, body) = server.export(owner, copy).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    assert_eq!(server.store.puts()[1].bytes, BUDGET_CSV.as_bytes());
    server.finish().await;
}
