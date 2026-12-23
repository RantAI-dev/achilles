#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
//! The room asks its handler about a new blob together with the asset it is written into.

mod support;

use std::any::Any;
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, PoisonError};

use achilles_auth::SessionContext;
use achilles_collab::access::{AccessCheck, DocRole};
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RoomManager;
use achilles_collab::store::RoomStore;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, BoxFuture, Changes, CompactionExtractor, CrdtAssetHandler, ExtractError,
    ExtractedContent, HandlerLimits, HandlerViolation, RootKind, WireUpdate,
};
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::SessionCheck;
use achilles_realtime::registry::{RegistrySettings, SocketRegistry};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use support::{
    FakeAccess, FakeSessions, FakeStore, GENERATION, Peer, TestHandler, new_session, open_socket,
};
use uuid::Uuid;
use yrs::Doc;

/// The test handler, which also keeps what it is asked about.
struct Asked {
    rules: TestHandler,
    asked: Mutex<Vec<(Uuid, Uuid, BTreeSet<Uuid>)>>,
}

impl CompactionExtractor for Asked {
    fn kind(&self) -> AssetKind {
        self.rules.kind()
    }

    fn extract(&self, doc: &Doc) -> Result<ExtractedContent, ExtractError> {
        self.rules.extract(doc)
    }
}

impl CrdtAssetHandler for Asked {
    fn limits(&self) -> HandlerLimits {
        self.rules.limits()
    }

    fn roots(&self) -> &'static [(&'static str, RootKind)] {
        self.rules.roots()
    }

    fn room_state(&self, doc: &Doc) -> Box<dyn Any + Send> {
        self.rules.room_state(doc)
    }

    fn check_update(
        &self,
        doc: &Doc,
        update: &WireUpdate,
        state: &mut (dyn Any + Send),
    ) -> Result<u64, HandlerViolation> {
        self.rules.check_update(doc, update, state)
    }

    fn validate_changes(
        &self,
        doc: &Doc,
        changes: &Changes,
        state: &mut (dyn Any + Send),
    ) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        self.rules.validate_changes(doc, changes, state)
    }

    fn check_blobs<'a>(
        &'a self,
        org_id: Uuid,
        ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
        self.rules.check_blobs(org_id, ids)
    }

    fn check_asset_blobs<'a>(
        &'a self,
        org_id: Uuid,
        asset_id: Uuid,
        ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
        let mut asked = self.asked.lock().unwrap_or_else(PoisonError::into_inner);
        asked.push((org_id, asset_id, ids.clone()));
        self.rules.check_blobs(org_id, ids)
    }
}

#[tokio::test(start_paused = true)]
async fn a_new_blob_is_asked_about_with_its_asset() {
    let handler = Arc::new(Asked {
        rules: TestHandler::new(),
        asked: Mutex::default(),
    });
    let access = Arc::new(FakeAccess::default());
    let sessions = Arc::new(FakeSessions::default());
    let handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>> = HashMap::from([(
        AssetKind::Doc,
        Arc::clone(&handler) as Arc<dyn CrdtAssetHandler>,
    )]);
    let manager = RoomManager::new(
        CollabConfig::default(),
        Arc::new(FakeStore::new()) as Arc<dyn RoomStore>,
        Arc::clone(&access) as Arc<dyn AccessCheck>,
        handlers,
    );
    let registry = SocketRegistry::new(
        RegistrySettings::default(),
        Arc::clone(&sessions) as Arc<dyn SessionCheck>,
    );
    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings::default(),
    ));
    let (org, asset) = (Uuid::now_v7(), Uuid::now_v7());
    let session: SessionContext = new_session(org);
    sessions.add(&session);
    access.grant(asset, &session, DocRole::Editor, "Ada");

    let mut client = open_socket(&manager, &registry, &tickets, &session, asset);
    client.expect_sync().await;
    let blob = Uuid::now_v7();
    client.update(GENERATION, Peer::new(1).paragraph_referencing(blob));
    assert_eq!(client.expect_ack().await, 1);

    let asked = handler.asked.lock().unwrap_or_else(PoisonError::into_inner);
    assert_eq!(*asked, [(org, asset, BTreeSet::from([blob]))]);
}
