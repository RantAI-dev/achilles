#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! A deck through the store that boot wires: compaction reads it with the registered handler, the
//! kept version reads back, its pictures stay pinned and its text is extracted. Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "../../achilles-slides/tests/support/mod.rs"]
mod support;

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
use achilles_server::crdt::boot::{self, CrdtBoot};
use achilles_slides::{SEED, SlidesHandler, stored_deck};
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::{WorkspaceCaller, WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use serde_json::json;
use sqlx::PgPool;
use support::{
    CLIENT, Client, add_paragraph, blob, body_at, deck, element_entries, make, map_at,
    page_entries, paragraph, run_of, val, with,
};
use tokio::sync::Notify;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{Doc, Map, Text, Transact, TransactionMut, Update, XmlElementRef};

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

/// An organization with one deck, and the document sync as boot wires it.
struct Wired {
    db: TestDb,
    boot: CrdtBoot,
    org_id: Uuid,
    asset_id: Uuid,
}

async fn wired() -> Wired {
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
                kind: AssetKind::Slide,
                title: "Quarterly review".to_owned(),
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
    Wired {
        db,
        boot,
        org_id,
        asset_id: asset.id,
    }
}

impl Wired {
    /// Stores the updates, compacts them and returns the content and id of the one version kept.
    async fn compacted(&self, updates: &[&[u8]]) -> (Doc, Uuid) {
        let store = self.boot.compaction_store();
        store
            .append_updates(self.org_id, self.asset_id, 1, updates)
            .await
            .unwrap();
        let outcome = store
            .compact(self.asset_id, CompactKind::Checkpoint)
            .await
            .unwrap();
        assert!(
            matches!(outcome, CompactOutcome::Compacted { .. }),
            "the compaction wrote a snapshot: {outcome:?}"
        );
        let page = store
            .list_versions(self.org_id, self.asset_id, None, 10)
            .await
            .unwrap();
        assert_eq!(page.versions.len(), 1);
        assert_eq!(page.versions[0].kind, SnapshotKind::Checkpoint);
        assert!(page.versions[0].is_current);

        let state = store.load_state(self.org_id, self.asset_id).await.unwrap();
        assert_eq!(state.current_snapshot_id, Some(page.versions[0].id));
        assert!(state.updates.is_empty());
        let kept = achilles_crdt::new_document();
        let content = state.snapshot.expect("the version's content");
        kept.transact_mut()
            .apply_update(Update::decode_v1(&content).unwrap())
            .unwrap();
        (kept, page.versions[0].id)
    }

    async fn end(self) {
        self.boot.drain_after_gateway().await;
        self.db.finish().await;
    }
}

/// Writes `words` into a paragraph.
fn type_into(txn: &mut TransactionMut<'_>, line: &XmlElementRef, words: &str) {
    let run = run_of(txn, line);
    run.insert(txn, 0, words);
}

/// A ready picture of the organization, registered on the deck.
async fn picture(pool: &PgPool, org: Uuid, asset: Uuid, id: Uuid) {
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, storage_key, \
         expires_at, uploaded_at) VALUES ($1, $2, $3, 16, 'image/png', 'picture.png', 'ready', $4, \
         now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(format!("blobs/{org}/{id}"))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height) \
         VALUES ($1, $2, $3, 640, 480)",
    )
    .bind(org)
    .bind(asset)
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_deck_is_compacted_and_its_version_reads_back() {
    let wired = wired().await;
    let typed = Client::new(CLIENT, SEED).edit(|txn, roots| {
        let title = body_at(txn, &roots.element(txn, "s1", "title"), "body");
        let line = paragraph(txn, &title, 0);
        type_into(txn, &line, "Sales in March");
    });

    let (kept, _) = wired.compacted(&[SEED, &typed]).await;

    assert_eq!(stored_deck(&kept).slides.len(), 1);
    assert_eq!(
        SlidesHandler::new().extract(&kept).unwrap().text,
        "Sales in March"
    );
    wired.end().await;
}

#[tokio::test]
async fn a_picture_on_a_deleted_slide_survives_compaction() {
    let wired = wired().await;
    // The stored deck shows its one picture, `blob(1)`, on the slide `s1`.
    let stored = deck();
    let deleted = Client::new(CLIENT, &stored).edit(|txn, roots| {
        roots.page(txn, "s1").insert(txn, "deleted", true);
    });
    picture(&wired.db.pool, wired.org_id, wired.asset_id, blob(1)).await;

    let (kept, version) = wired.compacted(&[&stored, &deleted]).await;

    assert!(stored_deck(&kept).slides.is_empty(), "the slide is deleted");
    let pinned: Vec<Uuid> = sqlx::query_scalar(
        "SELECT blob_id FROM crdt_snapshot_blob_pins WHERE org_id = $1 AND snapshot_id = $2",
    )
    .bind(wired.org_id)
    .bind(version)
    .fetch_all(&wired.db.pool)
    .await
    .unwrap();
    assert_eq!(pinned, vec![blob(1)]);
    wired.end().await;
}

#[tokio::test]
async fn the_search_text_holds_a_slide_a_table_and_the_notes() {
    let wired = wired().await;
    // The stored deck says "Hello" on the slide `s1`, which also holds the table `t1`.
    let stored = deck();
    let written = Client::new(CLIENT, &stored).edit(|txn, roots| {
        let cells = roots.table(txn, "cells");
        let cell = body_at(txn, &map_at(txn, &cells, "r1:c1:n1"), "body");
        let line = paragraph(txn, &cell, 0);
        type_into(txn, &line, "Office rent");
        let notes = body_at(txn, &roots.page(txn, "s1"), "notes");
        let line = paragraph(txn, &notes, 0);
        type_into(txn, &line, "Speak slowly");

        let entries = with(page_entries("slide"), "deleted", val(json!(true)));
        let gone = make(txn, &roots.pages, "s2", entries);
        let elements = map_at(txn, &gone, "elements");
        let text = make(txn, &elements, "e9", element_entries("text", false));
        let body = body_at(txn, &text, "body");
        let line = add_paragraph(txn, &body);
        type_into(txn, &line, "Discarded");
    });

    let (kept, _) = wired.compacted(&[&stored, &written]).await;

    assert_eq!(
        SlidesHandler::new().extract(&kept).unwrap().text,
        "Hello\nOffice rent\nSpeak slowly"
    );
    wired.end().await;
}
