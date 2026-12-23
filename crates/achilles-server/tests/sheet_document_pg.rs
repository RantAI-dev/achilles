#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! A sheet through the store that boot wires: compaction reads it with the registered handler and
//! the kept version reads back. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, LogOnly, OrgRole};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::asset_kind::AssetKind;
use achilles_core::config::WebConfig;
use achilles_crdt::{CompactKind, CompactOutcome, CompactionExtractor, SnapshotKind};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_realtime::BoxFuture;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::AuthState;
use achilles_server::crdt::boot;
use achilles_sheets::{SEED, SheetsHandler};
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::{WorkspaceCaller, WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use tokio::sync::Notify;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{Any, Array, ArrayPrelim, Doc, Map, Out, ReadTxn, Transact, Update};

const WEB_ORIGIN: &str = "http://web.allowed.test";

struct InactiveSessions;

impl SessionCheck for InactiveSessions {
    fn session_by_id(
        &self,
        _session_id: Uuid,
    ) -> BoxFuture<'_, Result<achilles_auth::SessionContext, SessionCheckError>> {
        Box::pin(async { Err(SessionCheckError::Inactive) })
    }
}

struct EmptyVisibility;

impl PresenceVisibility for EmptyVisibility {
    fn visible<'a>(
        &'a self,
        _viewer: &'a achilles_auth::SessionContext,
        _targets: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
        Box::pin(async { Ok(HashSet::new()) })
    }
}

fn apply(doc: &Doc, bytes: &[u8]) {
    let update = Update::decode_v1(bytes).unwrap();
    doc.transact_mut().apply_update(update).unwrap();
}

/// The update of a client that renames the seed's sheet and types into its first cell.
fn budget_edit() -> Vec<u8> {
    let doc = Doc::new();
    apply(&doc, SEED);
    let sheets = doc.get_or_insert_map("sheets");
    let mut txn = doc.transact_mut();
    let before = txn.state_vector();
    let Some(Out::YMap(sheet)) = sheets.iter(&txn).next().map(|(_, value)| value) else {
        panic!("the seed holds a sheet");
    };
    let first = |key: &str, txn: &yrs::TransactionMut<'_>| {
        let Some(Out::YArray(batches)) = sheet.get(txn, key) else {
            panic!("the {key} list");
        };
        let Some(Out::YArray(batch)) = batches.get(txn, 0) else {
            panic!("a batch of {key}");
        };
        let Some(Out::Any(Any::String(id))) = batch.get(txn, 0) else {
            panic!("an id of {key}");
        };
        id
    };
    let cell = format!("{}:{}", first("rows", &txn), first("cols", &txn));
    sheet.insert(&mut txn, "name", "Budget");
    let Some(Out::YArray(cells)) = sheet.get(&txn, "cells") else {
        panic!("the cells list");
    };
    let entry = Any::from(vec![Any::from(cell), Any::from("Pens")]);
    cells.push_back(&mut txn, ArrayPrelim::from([entry]));
    txn.encode_state_as_update_v1(&before)
}

#[tokio::test]
async fn a_sheet_is_compacted_and_its_version_reads_back() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth_svc = Arc::new(AuthService::new(
        pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));
    let (org_id, owner_id) = (Uuid::now_v7(), Uuid::now_v7());
    let mut tx = pool.begin().await.unwrap();
    create_org_with_owner(
        &mut tx,
        &auth_svc,
        OrgCreation::Bootstrap,
        org_id,
        "Sinar Abadi",
        owner_id,
        "rina.wijaya@sinar-abadi.test",
        "Rina Wijaya",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let workspace = WorkspaceService::new(pool.clone(), perm, WorkspaceHooks::default());
    let owner = WorkspaceCaller {
        user_id: owner_id,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    let asset = workspace
        .create_asset(
            &owner,
            CreateAssetInput {
                kind: AssetKind::Sheet,
                title: "Office budget".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();

    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings::default(),
    ));
    let gateway = Gateway::new(
        GatewaySettings::default(),
        tickets.clone(),
        Arc::new(InactiveSessions),
        Arc::new(EmptyVisibility),
        Arc::new(BroadcastBus::new(16)),
    );
    let auth = AuthState::new(
        auth_svc,
        WebConfig {
            cors_allowed_origins: Vec::new(),
            web_origin: WEB_ORIGIN.to_owned(),
            trusted_proxies: Vec::new(),
        },
        false,
        Duration::from_secs(3600),
    );
    let contributors = achilles_server::storage_boot::quota_contributors();
    let hooks = achilles_server::storage_boot::workspace_hooks(1_000_000, &contributors).unwrap();
    let boot = boot::build(
        pool,
        workspace,
        &hooks,
        Arc::new(Notify::new()),
        tickets,
        gateway,
        auth,
        vec![WEB_ORIGIN.to_owned()],
        1_048_576,
        Duration::from_secs(10),
    )
    .unwrap();
    let store = boot.compaction_store();

    store
        .append_updates(org_id, asset.id, 1, &[SEED, &budget_edit()])
        .await
        .unwrap();
    let outcome = store
        .compact(asset.id, CompactKind::Checkpoint)
        .await
        .unwrap();
    assert!(
        matches!(outcome, CompactOutcome::Compacted { .. }),
        "the compaction wrote a snapshot: {outcome:?}"
    );

    let page = store
        .list_versions(org_id, asset.id, None, 10)
        .await
        .unwrap();
    assert_eq!(page.versions.len(), 1);
    assert_eq!(page.versions[0].kind, SnapshotKind::Checkpoint);
    assert!(page.versions[0].is_current);

    let state = store.load_state(org_id, asset.id).await.unwrap();
    assert_eq!(state.current_snapshot_id, Some(page.versions[0].id));
    assert!(state.updates.is_empty());
    let kept = achilles_crdt::new_document();
    apply(&kept, &state.snapshot.expect("the version's content"));
    assert_eq!(
        achilles_sheets::project(&kept).unwrap().sheets[0].name,
        "Budget"
    );
    assert_eq!(
        SheetsHandler::new().extract(&kept).unwrap().text,
        "Budget\nPens"
    );

    boot.drain_after_gateway().await;
    db.finish().await;
}
