//! A server with the Word export wired to the real child program and to an object store in
//! memory, beside the in-process router of `doc_from_chat_pg` that writes the documents.

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, LogOnly};
use achilles_blobs::{
    BlobService, BoxFuture, ExportLimiter, ObjectStore, StoreError, VerifiedObject,
};
use achilles_core::config::{AppEnv, WebConfig};
use achilles_core::s3_config::S3Config;
use achilles_meetings::calls::CallService;
use achilles_notify::{NotificationEvent, NotificationPublisher, NotificationRegistry};
use achilles_office::{OfficeSemaphore, OfficeWorker};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::crdt::boot;
use achilles_server::office::exports::{ExportServices, RunningExports};
use achilles_server::storage_boot::{
    quota_contributors, workspace_hooks_for_test as workspace_hooks,
};
use achilles_server::{
    AppState, AuthState, CallsState, ChatState, LiveKitWebhookState, MeetingsState,
    NotificationsState, OrgState, ProbeError, ReadinessProbe, WsState,
    build_app_with_meetings_and_crdt,
};
use achilles_workspace::WorkspaceService;
use axum::Router;
use bytes::Bytes;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::support::World;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const LIMIT: u64 = 1 << 30;

/// What runs once, inside the next read or write of the store.
type Hook = Mutex<Option<BoxFuture<'static, ()>>>;

/// Objects in memory.
#[derive(Default)]
pub struct MemStore {
    objects: Mutex<HashMap<String, Bytes>>,
    reads: Mutex<Vec<String>>,
    writes: Mutex<Vec<String>>,
    pub during_read: Hook,
    pub during_put: Hook,
    pub refuses_reads: Mutex<bool>,
    pub refuses_puts: Mutex<bool>,
}

impl MemStore {
    pub fn hold(&self, key: &str, bytes: Vec<u8>) {
        self.objects
            .lock()
            .unwrap()
            .insert(key.to_owned(), bytes.into());
    }

    pub fn object(&self, key: &str) -> Bytes {
        self.objects.lock().unwrap()[key].clone()
    }

    /// The keys read so far.
    pub fn reads(&self) -> Vec<String> {
        self.reads.lock().unwrap().clone()
    }

    /// The keys written so far.
    pub fn writes(&self) -> Vec<String> {
        self.writes.lock().unwrap().clone()
    }
}

async fn run(hook: &Hook) {
    let hook = hook.lock().unwrap().take();
    if let Some(hook) = hook {
        hook.await;
    }
}

impl ObjectStore for MemStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move {
            let objects = self.objects.lock().unwrap();
            Ok(objects.get(key).map(|bytes| bytes.len() as u64))
        })
    }
    fn copy<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }
    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }
    fn read_head<'a>(
        &'a self,
        key: &'a str,
        max: usize,
    ) -> BoxFuture<'a, Result<Vec<u8>, StoreError>> {
        Box::pin(async move {
            self.reads.lock().unwrap().push(key.to_owned());
            run(&self.during_read).await;
            if *self.refuses_reads.lock().unwrap() {
                return Err(StoreError::Upstream("GET returned 500".to_owned()));
            }
            let objects = self.objects.lock().unwrap();
            let bytes = objects.get(key).ok_or(StoreError::Missing)?;
            Ok(bytes.slice(..bytes.len().min(max)).to_vec())
        })
    }
    fn delete<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }
    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        _content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            run(&self.during_put).await;
            if *self.refuses_puts.lock().unwrap() {
                return Err(StoreError::Upstream("PUT returned 500".to_owned()));
            }
            self.writes.lock().unwrap().push(key.to_owned());
            self.objects.lock().unwrap().insert(key.to_owned(), bytes);
            Ok(())
        })
    }
}

struct OkProbe;
impl ReadinessProbe for OkProbe {
    fn check_postgres(&self) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }
}

struct InactiveSessions;
impl SessionCheck for InactiveSessions {
    fn session_by_id(
        &self,
        _session_id: Uuid,
    ) -> achilles_realtime::BoxFuture<'_, Result<achilles_auth::SessionContext, SessionCheckError>>
    {
        Box::pin(async { Err(SessionCheckError::Inactive) })
    }
}

struct EmptyVisibility;
impl PresenceVisibility for EmptyVisibility {
    fn visible<'a>(
        &'a self,
        _viewer: &'a achilles_auth::SessionContext,
        _targets: &'a [Uuid],
    ) -> achilles_realtime::BoxFuture<'a, Result<std::collections::HashSet<Uuid>, VisibilityError>>
    {
        Box::pin(async { Ok(std::collections::HashSet::new()) })
    }
}

struct NoopPublisher;
impl NotificationPublisher for NoopPublisher {
    fn publish_to_user(&self, _org_id: Uuid, _user_id: Uuid, _event: NotificationEvent) {}
}

/// How the export server differs from the usual one.
pub struct Setup {
    pub semaphore: Arc<OfficeSemaphore>,
    /// The program that writes the file.
    pub program: &'static str,
    pub limiter: ExportLimiter,
}

impl Default for Setup {
    fn default() -> Self {
        Self {
            semaphore: Arc::new(OfficeSemaphore::new(1)),
            program: env!("CARGO_BIN_EXE_achilles-server"),
            limiter: ExportLimiter::new(),
        }
    }
}

pub struct ExportServer {
    pub app: Router,
    pub store: Arc<MemStore>,
    pub semaphore: Arc<OfficeSemaphore>,
    boot: boot::CrdtBoot,
}

impl ExportServer {
    pub fn new(world: &World, setup: Setup) -> Self {
        let pool = world.pool.clone();
        let settings = AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        };
        let auth_svc = Arc::new(AuthService::new(pool.clone(), Arc::new(LogOnly), settings));
        let web = WebConfig {
            cors_allowed_origins: Vec::new(),
            web_origin: WEB_ORIGIN.to_owned(),
            trusted_proxies: Vec::new(),
        };
        let auth = AuthState::new(auth_svc, web, false, Duration::from_secs(3600));
        let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
        let hooks = workspace_hooks(LIMIT, &quota_contributors()).unwrap();
        let notify = Arc::new(Notify::new());
        let store = Arc::new(MemStore::default());
        let s3 = S3Config {
            endpoint: "http://s3.internal:8333".to_owned(),
            public_endpoint: "https://blobs.example.test".to_owned(),
            bucket: "achilles-test".to_owned(),
            region: "us-east-1".to_owned(),
            access_key_id: "test-key".to_owned(),
            secret_access_key: "test-secret".to_owned(),
            timeout: Duration::from_secs(30),
            upload_ttl: Duration::from_secs(900),
            download_ttl: Duration::from_secs(300),
            max_size_bytes: 26_214_400,
        };
        let blobs = BlobService::new(pool.clone(), Arc::clone(&perm), store.clone(), s3)
            .with_export_limiter(Arc::new(setup.limiter));
        let blobs = Arc::new(blobs);
        let tickets = Arc::new(TicketStore::new(
            Arc::new(SystemClock),
            TicketSettings::default(),
        ));
        let gateway = Gateway::new(
            GatewaySettings::default(),
            Arc::clone(&tickets),
            Arc::new(InactiveSessions),
            Arc::new(EmptyVisibility),
            Arc::new(BroadcastBus::new(16)),
        );
        let boot = boot::build(
            pool.clone(),
            WorkspaceService::new(pool.clone(), Arc::clone(&perm), hooks.clone()),
            &hooks,
            Arc::clone(&notify),
            Arc::clone(&tickets),
            Arc::clone(&gateway),
            auth.clone(),
            vec![WEB_ORIGIN.to_owned()],
            1_048_576,
            Duration::from_secs(10),
        )
        .unwrap();
        let services = ExportServices {
            blobs: Arc::clone(&blobs),
            store: store.clone(),
            semaphore: Arc::clone(&setup.semaphore),
            running: RunningExports::default(),
            child: Some(Arc::new(OfficeWorker::with_program(setup.program))),
            pool: pool.clone(),
            perm: Arc::clone(&perm),
        };
        let org = OrgState::new(auth.clone(), pool.clone(), Arc::clone(&perm))
            .with_workspace_hooks(workspace_hooks(LIMIT, &quota_contributors()).unwrap());
        let chat = ChatState::new(
            auth.clone(),
            pool.clone(),
            Arc::clone(&perm),
            Arc::clone(&notify),
            Some(Arc::clone(&blobs)),
        );
        let notifications = NotificationsState::new(
            auth.clone(),
            pool.clone(),
            Arc::new(NotificationRegistry::new()),
            Arc::new(NoopPublisher),
        );
        let calls = CallService::new(
            pool.clone(),
            Arc::clone(&perm),
            None,
            Arc::clone(&notify),
            Arc::new(achilles_message::CardRegistry::with_builtins()),
        );
        let app = build_app_with_meetings_and_crdt(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            org,
            Some(blobs),
            WsState::new(auth.clone(), gateway, tickets, Vec::new()),
            chat,
            notifications,
            MeetingsState::new(auth.clone(), pool.clone(), perm, None, ""),
            CallsState::new(auth, Arc::new(calls), None),
            LiveKitWebhookState::new(pool, None),
            AppEnv::Test,
            None,
            Some(boot.state.clone().with_office_exports(Some(services))),
        );
        Self {
            app,
            store,
            semaphore: setup.semaphore,
            boot,
        }
    }

    pub async fn finish(self) {
        self.boot.drain_after_gateway().await;
    }
}
