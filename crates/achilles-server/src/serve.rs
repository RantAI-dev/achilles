use std::future::{Future, IntoFuture};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, CompositeMembershipHook, LogOnly};
use achilles_blobs::{BlobError, BlobService, ObjectStore, S3ObjectStore};
use achilles_core::config::{AppEnv, Config, MediaPlaneMode, RecordingBackend};
use achilles_db::jobs::{JobRegistry, JobRegistryError};
use achilles_db::outbox::{OutboxRouter, OutboxRouterError};
use achilles_db::{Db, DbError};
use achilles_meetings::calls::{
    CallService, CallsContactPairHook, CallsLifecycleHook, PgActiveCallReader, register_call_card,
    register_call_job_handlers,
};
use achilles_meetings::livekit::{
    LiveKitEgressPlane, LiveKitMediaPlane, NoopEgressPlane, NoopMediaPlane, WebhookVerifier,
};
use achilles_meetings::{
    EgressPlane, LogKeyConfigError, LogKeyring, MediaError, MediaPlane, MeetingsMembershipHook,
    RecordingWakes,
};
use achilles_notify::{NotificationPublisher, NotificationRegistry, RegistryError};
use achilles_office::OfficeSemaphore;
use achilles_perm::PgPermissionService;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{Gateway, GatewaySettings};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_workspace::storage::PgBlobQuotaGuard;
use tokio::net::TcpListener;
use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;

use crate::auth::{AuthState, CAPABILITIES};
use crate::calls::CallsState;
use crate::chat::{ChatState, GatewayFanout};
use crate::meetings::{LiveKitWebhookState, MeetingsState, RecordingSetup};
use crate::notifications::{
    CalendarNotificationSource, CallsNotificationSource, ChatNotificationSource,
    DocsNotificationSource, GatewayNotificationPublisher, NotificationsState,
    WorkNotificationSource, WorkspaceNotificationSource,
};
use crate::office;
use crate::org::OrgState;
use crate::ready::AppState;
use crate::recordings::RecordingWorkers;
use crate::router::build_app_with_meetings_and_crdt;
use crate::test_jobs::{ContractPingJob, TestJobsState};
use crate::ws::WsState;
use crate::ws::deps::{AuthSessionCheck, PgPresenceVisibility};

/// Errors returned while starting or running the HTTP server. Each variant carries exactly one
/// message prefix and `main` prints `{err}` without adding its own, so a start failure names its
/// cause once.
#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    // The parse happens here, not in achilles-core, so the libpq URL grammar has one parser (sqlx's).
    #[error("configuration error: DATABASE_URL is not a valid PostgreSQL connection URL")]
    InvalidDatabaseUrl,
    // The decoding happens in achilles-meetings: achilles-core has no base64.
    #[error("configuration error: {0}")]
    RecordingLogKey(#[from] LogKeyConfigError),
    #[error(
        "configuration error: ACHILLES_RECORDING_LOG_KEY is required with ACHILLES_RECORDING_BACKEND=rust"
    )]
    RecordingLogKeyMissing,
    #[error("database error: {0}")]
    Db(#[from] DbError),
    #[error("blob storage initialization failed: {0}")]
    Blob(#[from] BlobError),
    #[error("media plane initialization failed: {0}")]
    Media(#[from] MediaError),
    #[error("notification registry error: {0}")]
    NotifyRegistry(#[from] RegistryError),
    #[error("outbox router error: {0}")]
    OutboxRouter(#[from] OutboxRouterError),
    #[error("card registry error: {0}")]
    CardRegistry(#[from] achilles_message::CardRegistryError),
    #[error("scheduled job registry error: {0}")]
    JobRegistry(#[from] JobRegistryError),
    #[error("workspace hooks error: {0}")]
    WorkspaceHooks(#[from] achilles_workspace::WorkspaceHooksError),
    #[error("failed to bind listener: {0}")]
    Bind(std::io::Error),
    #[error("server error: {0}")]
    Serve(std::io::Error),
    #[error("failed to initialize logger: {0}")]
    Logging(#[from] tracing::subscriber::SetGlobalDefaultError),
    #[error(
        "document handler for {kind:?} allows updates up to {handler_bytes} bytes, above the store limit {store_bytes}"
    )]
    CrdtHandlerLimit {
        kind: achilles_core::asset_kind::AssetKind,
        handler_bytes: usize,
        store_bytes: usize,
    },
}

/// The master key of the recording logs, or `None` when `ACHILLES_RECORDING_LOG_KEY` is unset.
fn recording_log_keyring(config: &Config) -> Result<Option<LogKeyring>, LogKeyConfigError> {
    config
        .recording_log_key
        .as_ref()
        .map(|text| LogKeyring::from_base64(text.expose_secret()))
        .transpose()
}

/// Creates the lazy database pool, the auth and blob services, binds `config.host:config.port`,
/// and serves until SIGINT or SIGTERM. Never applies migrations: that is the `migrate` subcommand's
/// deploy step (docs/cutover.md).
pub async fn run(config: Config) -> Result<(), ServerError> {
    // A bad key stops the start, also with Go Egress, not the first recording.
    let keyring = recording_log_keyring(&config)?;
    let rust_keyring = match (config.recording_backend, keyring) {
        (RecordingBackend::Rust, Some(keyring)) => Some(Arc::new(keyring)),
        // The parser refuses this too. Without the check here new recordings would go to Egress.
        (RecordingBackend::Rust, None) => return Err(ServerError::RecordingLogKeyMissing),
        (RecordingBackend::Egress, _) => None,
    };
    // Taken before `config` is partially moved below.
    let gateway_share = gateway_wait(&config);
    let db = Db::connect_lazy(&config.db).map_err(|err| match err {
        DbError::InvalidUrl => ServerError::InvalidDatabaseUrl,
        other => ServerError::Db(other),
    })?;
    let state = AppState::new(Arc::new(db.clone()), config.ready_timeout);
    let auth_service = Arc::new(AuthService::new(
        db.pool().clone(),
        Arc::new(LogOnly),
        AuthSettings::from_config(&config.auth, &config.web),
    ));
    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings::default(),
    ));
    let bus = Arc::new(BroadcastBus::new(256));
    let sessions = Arc::new(AuthSessionCheck::new(Arc::clone(&auth_service)));
    let visibility = Arc::new(PgPresenceVisibility::new(db.pool().clone()));
    let gateway = Gateway::new(
        GatewaySettings::default(),
        Arc::clone(&tickets),
        sessions,
        visibility,
        bus,
    );
    if !config.media_incomplete.is_empty() {
        tracing::warn!(
            missing = ?config.media_incomplete,
            "LiveKit media plane configuration is incomplete; meetings disabled"
        );
    }
    if config.recording_backend == RecordingBackend::Egress
        && config.recording.egress_enabled
        && config.recording_template_url.is_none()
        && config
            .media
            .as_ref()
            .is_some_and(|media| media.mode == MediaPlaneMode::LiveKit)
    {
        tracing::warn!(
            "ACHILLES_RECORDING_TEMPLATE_URL is unset, so recordings of rooms with no published \
             media will time out"
        );
    }
    let (media, egress, public_url, webhook_verifier) = match &config.media {
        Some(media_cfg) => {
            let (plane, egress): (Arc<dyn MediaPlane>, Arc<dyn EgressPlane>) = match media_cfg.mode
            {
                MediaPlaneMode::LiveKit => {
                    let url = media_cfg.url.as_deref().ok_or_else(|| {
                        ServerError::Media(MediaError::Transport("missing LiveKit URL".to_owned()))
                    })?;
                    let keys = media_cfg.keys.clone().ok_or_else(|| {
                        ServerError::Media(MediaError::Transport("missing LiveKit keys".to_owned()))
                    })?;
                    (
                        Arc::new(LiveKitMediaPlane::new(url, keys.clone())?),
                        Arc::new(
                            LiveKitEgressPlane::new(url, keys)?
                                .with_template_url(config.recording_template_url.clone()),
                        ),
                    )
                }
                MediaPlaneMode::Noop => (
                    Arc::new(NoopMediaPlane::new(media_cfg.keys.clone())),
                    Arc::new(NoopEgressPlane::new()),
                ),
            };
            let verifier = media_cfg.keys.clone().map(WebhookVerifier::new);
            (
                Some(plane),
                Some(egress),
                media_cfg.public_url.clone(),
                verifier,
            )
        }
        None => (None, None, String::new(), None),
    };
    let mut capabilities = server_capabilities(
        config.media.is_some(),
        config.s3.is_some(),
        config.recording.egress_enabled || rust_keyring.is_some(),
    );
    // An import reads its source from object storage, so without it there is no import.
    let office_readers = if config.s3.is_some() {
        office::boot::readers().await
    } else {
        None
    };
    if office_readers
        .as_ref()
        .is_some_and(office::boot::Readers::offers_a_format)
    {
        capabilities.push(office::CAPABILITY.to_owned());
    }
    // An export needs both too: the readers exist only with storage and a child program.
    if office_readers.is_some() {
        capabilities.push(office::DOCS_EXPORT_CAPABILITY.to_owned());
        capabilities.push(office::SHEETS_EXPORT_CAPABILITY.to_owned());
    }
    let auth = AuthState::new(
        auth_service,
        config.web.clone(),
        config.auth.cookie_secure,
        config.auth.session_ttl,
    )
    .with_gateway(Arc::clone(&gateway))
    .with_capabilities(capabilities)
    .with_upload_max_bytes(config.s3.as_ref().map(|s3| s3.max_size_bytes))
    .with_multipart_upload_max_bytes(
        config
            .large_files
            .map(|large| large.multipart_max_size_bytes),
    );
    // The one wake every outbox writer uses: it wakes the dispatcher after a commit that wrote rows.
    let notify = Arc::new(Notify::new());
    // The org's Workspace storage quota. One guard serves the blob service and the blob
    // reclaim job.
    let quota_limit = config.workspace.org_quota_bytes;
    let contributors = crate::storage_boot::quota_contributors();
    let blob_quota_guard = Arc::new(PgBlobQuotaGuard::new(
        quota_limit,
        Arc::clone(&contributors),
    ));
    // The object store is kept beside the blob service: the blob reclaim job deletes through it.
    let (blobs, blob_store) = match config.s3 {
        Some(s3_config) => {
            let perm = Arc::new(PgPermissionService::new(db.pool().clone()));
            let store = Arc::new(S3ObjectStore::new(&s3_config)?);
            let blob_store: Arc<dyn ObjectStore> = store.clone();
            let blobs = Arc::new(
                BlobService::new(db.pool().clone(), perm, store, s3_config)
                    .with_large_files(config.large_files.unwrap_or_default())
                    .with_outbox_wake(Arc::clone(&notify))
                    .with_quota_guard(blob_quota_guard.clone()),
            );
            (Some(blobs), Some(blob_store))
        }
        None => (None, None),
    };
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(db.pool().clone()));
    // Wakes the notification consumer each time the dispatcher claims a committed row.
    let consumer_wake = Arc::new(Notify::new());
    let recording_wakes = RecordingWakes::new(Some(Arc::clone(&notify)));
    let meetings = MeetingsState::new(
        auth.clone(),
        db.pool().clone(),
        Arc::clone(&perm),
        media.clone(),
        public_url,
    )
    .with_web_origin(config.web.web_origin.clone())
    .with_outbox_wake(Arc::clone(&notify))
    .with_recording(RecordingSetup {
        egress: egress.clone(),
        config: config.recording,
        wakes: recording_wakes.clone(),
        blobs: blobs.clone(),
    });
    let meetings = match &rust_keyring {
        Some(keyring) => meetings.with_rust_recorder(Arc::clone(keyring)),
        None => meetings,
    };
    let job_wake = Arc::new(Notify::new());
    // A full quota refuses a new or duplicated Doc, Sheet, Slide, Form or Base; a Drive file is
    // checked at attach. Compaction releases the reservations of the blobs it pins.
    // Docs, Sheets and Slides duplicate their CRDT content, a Drive file its current version.
    let workspace_hooks = crate::storage_boot::workspace_hooks(quota_limit, &contributors)?;
    let purge_trash_hooks = Arc::new(workspace_hooks.clone());
    let thumbnail_tasks = crate::ThumbnailTasks::default();
    let complete_tasks = crate::CompleteTasks::default();
    let org = OrgState::new(auth.clone(), db.pool().clone(), Arc::clone(&perm))
        .with_thumbnail_tasks(thumbnail_tasks.clone())
        .with_complete_tasks(complete_tasks.clone())
        .with_blobs(blobs.clone())
        .with_workspace_hooks(workspace_hooks)
        .with_team_space_provisioner(Arc::new(achilles_workspace::PgTeamSpaceProvisioner::new()))
        .with_team_work_detach(Arc::new(achilles_tasks::PgTeamWorkDetach::new()))
        .with_gateway(Arc::clone(&gateway))
        .with_live_meetings(meetings.live_meeting_availability())
        .with_conference(meetings.conference_provisioner(), meetings.has_media())
        .with_meeting_open_check(meetings.meeting_open_check())
        .with_outbox_wake(Arc::clone(&notify))
        .with_pair_hook(Arc::new(CallsContactPairHook::with_wake(Arc::clone(
            &job_wake,
        ))))
        .with_membership_hook(Arc::new(
            CompositeMembershipHook::new()
                .with(Arc::new(achilles_message::ChatMembershipHook::with_wake(
                    Arc::clone(&notify),
                )))
                .with(Arc::new(MeetingsMembershipHook::with_wake(Arc::clone(
                    &job_wake,
                )))),
        ));
    // Routes `aggregate` outbox rows; a row of an aggregate type with no handler fails closed.
    let outbox_router = Arc::new(build_outbox_router()?);
    let mut cards = achilles_message::CardRegistry::with_builtins();
    register_call_card(&mut cards)?;
    crate::docs::card::register_doc_card(&mut cards)?;
    let cards = Arc::new(cards);
    let mut chat = ChatState::new(
        auth.clone(),
        db.pool().clone(),
        Arc::clone(&perm),
        Arc::clone(&notify),
        blobs.clone(),
    )
    .with_card_registry(Arc::clone(&cards));
    chat = chat.with_lifecycle_hook(Arc::new(CallsLifecycleHook));
    if media.is_some() {
        chat = chat.with_active_call_reader(Arc::new(PgActiveCallReader::new(db.pool().clone())));
    }
    let mut registry = NotificationRegistry::new()
        .register(Arc::new(ChatNotificationSource::new(
            Arc::clone(&perm),
            db.pool().clone(),
        )))?
        .register(Arc::new(CalendarNotificationSource::new(db.pool().clone())))?
        .register(Arc::new(WorkspaceNotificationSource::new(
            Arc::clone(&perm),
            db.pool().clone(),
        )))?
        .register(Arc::new(DocsNotificationSource::new(
            Arc::clone(&perm),
            db.pool().clone(),
        )))?
        .register(Arc::new(WorkNotificationSource::new(db.pool().clone())))?;
    if media.is_some() {
        registry = registry.register(Arc::new(CallsNotificationSource::new(
            Arc::clone(&perm),
            db.pool().clone(),
        )))?;
    }
    let registry = Arc::new(registry);
    let publisher: Arc<dyn NotificationPublisher> =
        Arc::new(GatewayNotificationPublisher::new(Arc::clone(&gateway)));
    let notifications = NotificationsState::new(
        auth.clone(),
        db.pool().clone(),
        Arc::clone(&registry),
        Arc::clone(&publisher),
    );
    let call_service = Arc::new(CallService::new(
        db.pool().clone(),
        Arc::clone(&perm),
        media.clone(),
        Arc::clone(&notify),
        cards,
    ));
    let calls = CallsState::new(auth.clone(), call_service, media.clone());
    let webhook = LiveKitWebhookState::new(db.pool().clone(), webhook_verifier)
        .with_recording_wakes(recording_wakes.clone());
    let ws = WsState::new(
        auth,
        Arc::clone(&gateway),
        tickets,
        config.ws.allowed_origins.clone(),
    );
    let crdt_boot = crate::crdt::boot::build(
        db.pool().clone(),
        org.workspace_service(),
        &purge_trash_hooks,
        Arc::clone(&notify),
        Arc::clone(&ws.tickets),
        Arc::clone(&gateway),
        ws.auth.clone(),
        config.ws.allowed_origins.clone(),
        config.crdt.max_frame_bytes,
        config.shutdown_timeout,
    )?;
    // Made once: imports and exports share the job slots.
    let office_slots = Arc::new(OfficeSemaphore::new(config.office.max_concurrent_jobs));
    let office_exports = blobs.clone().zip(blob_store.clone()).map(|(blobs, store)| {
        office::exports::ExportServices {
            blobs,
            store,
            semaphore: Arc::clone(&office_slots),
            running: office::exports::RunningExports::default(),
            child: office_readers.as_ref().map(office::boot::Readers::child),
            pool: db.pool().clone(),
            perm: Arc::clone(&perm),
        }
    });
    let office_imports = match (office_readers, blobs.clone(), blob_store.clone()) {
        (Some(readers), Some(blobs), Some(store)) => {
            Some(readers.service(office::boot::Services {
                pool: db.pool().clone(),
                quota_guard: blob_quota_guard.clone(),
                blobs,
                store,
                semaphore: office_slots,
                workspace: org.workspace_service(),
                crdt: Arc::clone(&crdt_boot.state.store),
                document_limits: crdt_boot.document_limits.clone(),
                outbox_wake: Arc::clone(&notify),
            }))
        }
        _ => None,
    };
    let org = org
        .with_thread_notifier(Arc::new(crdt_boot.state.clone()))
        .with_asked_rechecks(crdt_boot.asked_rechecks.clone())
        .with_office_imports(office_imports.clone());
    let mut job_registry = JobRegistry::new();
    if config.env == AppEnv::Test {
        job_registry = job_registry.register(Arc::new(ContractPingJob))?;
    }
    let job_registry = achilles_meetings::register_job_handlers(job_registry, media.clone())?;
    let job_registry = meetings.register_calendar_notice_handler(job_registry)?;
    let job_registry = register_call_job_handlers(job_registry, media)?;
    let job_registry = achilles_calendar::reminders::register_job_handlers(job_registry)?;
    let job_registry = achilles_contacts::register_job_handlers(
        job_registry,
        Arc::new(achilles_workspace::PgTeamSpaceProvisioner::new()),
    )?;
    let job_registry = achilles_workspace::assets::register_job_handlers(job_registry)?;
    let job_registry = achilles_tasks::items::image_cleanup::register_job_handlers(job_registry)?;
    // Without object storage there are no blobs to reclaim, so the job is not registered.
    let job_registry = match blob_store.clone() {
        Some(store) => achilles_blobs::register_job_handlers_with_quota_guard(
            job_registry,
            store,
            blob_quota_guard.clone(),
        )?,
        None => job_registry,
    };
    let job_registry = Arc::new(job_registry);
    let test_jobs = (config.env == AppEnv::Test).then(|| {
        TestJobsState::new(
            db.pool().clone(),
            Arc::clone(&job_registry),
            Arc::clone(&notify),
        )
    });
    let leftover_finder = meetings.leftover_meeting_finder();
    let calendar_notice_reader = meetings.calendar_notice_reader();
    let router = build_app_with_meetings_and_crdt(
        state,
        org,
        blobs.clone(),
        ws,
        chat,
        notifications,
        meetings,
        calls,
        webhook,
        config.env,
        test_jobs,
        Some(crdt_boot.state.clone().with_office_exports(office_exports)),
    );

    let addr = SocketAddr::from((config.host, config.port));
    let listener = TcpListener::bind(addr).await.map_err(ServerError::Bind)?;
    let local_addr = listener.local_addr().map_err(ServerError::Bind)?;

    tracing::info!(
        host = %local_addr.ip(),
        port = local_addr.port(),
        "server started"
    );

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    crdt_boot.spawn_worker();
    let import_loop = office::boot::Loop::spawn(office_imports, &shutdown_tx);
    let dispatcher_handle = tokio::spawn(achilles_db::outbox::run_dispatcher(
        db.pool().clone(),
        outbox_router,
        Arc::clone(&notify),
        Arc::clone(&consumer_wake),
        Arc::new(GatewayFanout::new(Arc::clone(&gateway))),
        shutdown_tx.subscribe(),
    ));
    let notify_consumer_handle = tokio::spawn(achilles_notify::run_consumer(
        db.pool().clone(),
        registry,
        publisher,
        consumer_wake,
        shutdown_tx.subscribe(),
    ));
    let sweeper_handle = tokio::spawn(achilles_db::jobs::run_sweeper(
        db.pool().clone(),
        Arc::clone(&job_registry),
        job_wake,
        Arc::clone(&notify),
        shutdown_tx.subscribe(),
    ));
    let recovery_handle = tokio::spawn(achilles_db::jobs::run_recovery(
        db.pool().clone(),
        job_registry,
        Arc::clone(&notify),
        shutdown_tx.subscribe(),
    ));
    let version_thinning_handle = tokio::spawn(achilles_crdt::run_version_thinning_loop(
        db.pool().clone(),
        Arc::clone(purge_trash_hooks.legal_hold_guard()),
        achilles_crdt::VERSION_THINNING_FIRST_DELAY,
        achilles_crdt::VERSION_THINNING_INTERVAL,
        shutdown_tx.subscribe(),
    ));
    let file_version_thinning_handle =
        tokio::spawn(achilles_workspace::files::run_file_version_thinning_loop(
            db.pool().clone(),
            Arc::clone(purge_trash_hooks.legal_hold_guard()),
            achilles_workspace::files::FILE_VERSION_THINNING_FIRST_DELAY,
            achilles_workspace::files::FILE_VERSION_THINNING_INTERVAL,
            shutdown_tx.subscribe(),
        ));
    let purge_trash_handle = tokio::spawn(achilles_workspace::storage::run_purge_trash_loop(
        db.pool().clone(),
        purge_trash_hooks,
        achilles_workspace::storage::PURGE_TRASH_FIRST_DELAY,
        achilles_workspace::storage::PURGE_TRASH_INTERVAL,
        shutdown_tx.subscribe(),
    ));
    let session_repair_handle = tokio::spawn(achilles_meetings::run_session_repair(
        db.pool().clone(),
        shutdown_tx.subscribe(),
    ));
    let leftover_repair_handle = tokio::spawn(achilles_meetings::run_leftover_repair(
        db.pool().clone(),
        leftover_finder,
        calendar_notice_reader,
        Some(notify),
        shutdown_tx.subscribe(),
    ));
    let recording_workers = RecordingWorkers::spawn(
        db.pool(),
        egress,
        blobs,
        blob_store,
        config.recording.egress_enabled,
        &recording_wakes,
        &shutdown_tx,
    )
    .cover_rust_recordings(db.pool(), &recording_wakes, &shutdown_tx);

    let mut server = std::pin::pin!(
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>()
        )
        .with_graceful_shutdown(async move {
            while !*shutdown_rx.borrow() {
                if shutdown_rx.changed().await.is_err() {
                    break;
                }
            }
        })
        .into_future()
    );

    tokio::select! {
        result = &mut server => {
            let _ = shutdown_tx.send(true);
            // The server stopped by itself, so nothing bounds this wait except the same
            // timeout the signal path has always had: sockets close, rooms checkpoint,
            // then the compaction worker stops, all inside the one bounded shutdown.
            let shutdown = async {
                drain_and_join_workers(
                    &gateway,
                    &crdt_boot,
                    gateway_share,
                    dispatcher_handle,
                    notify_consumer_handle,
                    sweeper_handle,
                    recovery_handle,
                    purge_trash_handle,
                    version_thinning_handle,
                    file_version_thinning_handle,
                    session_repair_handle,
                    leftover_repair_handle,
                    recording_workers,
                )
                .await;
                wait_for_detached_tasks(&thumbnail_tasks, &complete_tasks).await;
                import_loop.stopped().await;
            };
            let _ = run_bounded_shutdown(config.shutdown_timeout, shutdown).await;
            result.map_err(ServerError::Serve)?;
        }
        () = wait_for_shutdown_signal() => {
            let _ = shutdown_tx.send(true);
            let shutdown = async {
                let (server_res, ()) = tokio::join!(
                    &mut server,
                    drain_and_join_workers(
                        &gateway,
                        &crdt_boot,
                        gateway_share,
                        dispatcher_handle,
                        notify_consumer_handle,
                        sweeper_handle,
                        recovery_handle,
                        purge_trash_handle,
                        version_thinning_handle,
                        file_version_thinning_handle,
                        session_repair_handle,
                        leftover_repair_handle,
                        recording_workers,
                    ),
                );
                // After the HTTP server, the detached tasks: thumbnail commits and
                // blob completions must land (or lose to this timeout) before the
                // process goes.
                wait_for_detached_tasks(&thumbnail_tasks, &complete_tasks).await;
                import_loop.stopped().await;
                server_res
            };
            if let Ok(result) = run_bounded_shutdown(config.shutdown_timeout, shutdown).await {
                result.map_err(ServerError::Serve)?;
            }
        }
    }

    tracing::info!("server stopped");
    Ok(())
}

/// The gateway drain's share of the shutdown timeout: what `shutdown_budget` leaves
/// after the room checkpoints' share, so a socket ignoring the close cannot starve
/// the checkpoints. Never the whole timeout while the checkpoint share is positive.
fn gateway_wait(config: &Config) -> Duration {
    crate::crdt::boot::shutdown_budget(config.shutdown_timeout).0
}

/// Drains the gateway and rooms and joins every background worker in the same
/// `tokio::join!`, so a slow worker pass gets the same share of the shutdown bound on
/// both exit paths. The revocation tailer is signalled before the gateway drain
/// below, its handle is joined inside `drain_after_gateway` before the rooms drain,
/// rooms checkpoint, and only then does the compaction worker stop. Both exit paths
/// (signal and self-stop) come through here, so the tailer is stopped and joined on each.
///
/// Shared by the signal and self-stop branches so the two joins cannot drift apart.
#[allow(
    clippy::too_many_arguments,
    reason = "shutdown joins one handle per background worker"
)]
pub(crate) async fn drain_and_join_workers(
    gateway: &Gateway,
    crdt_boot: &crate::crdt::boot::CrdtBoot,
    gateway_wait: Duration,
    dispatcher_handle: JoinHandle<()>,
    notify_consumer_handle: JoinHandle<()>,
    sweeper_handle: JoinHandle<()>,
    recovery_handle: JoinHandle<()>,
    purge_trash_handle: JoinHandle<()>,
    version_thinning_handle: JoinHandle<()>,
    file_version_thinning_handle: JoinHandle<()>,
    session_repair_handle: JoinHandle<()>,
    leftover_repair_handle: JoinHandle<()>,
    recording_workers: RecordingWorkers,
) {
    // Stop the revocation tailer as shutdown begins; its handle is joined inside
    // `drain_after_gateway`, before the rooms drain.
    crdt_boot.stop_revocation_tailer();
    let drain = async {
        gateway.shutdown(gateway_wait).await;
        crdt_boot.drain_after_gateway().await;
    };
    let _ = tokio::join!(
        drain,
        dispatcher_handle,
        notify_consumer_handle,
        sweeper_handle,
        recovery_handle,
        purge_trash_handle,
        version_thinning_handle,
        file_version_thinning_handle,
        session_repair_handle,
        leftover_repair_handle,
        recording_workers.join(),
    );
}

/// Waits for both detached-task counts to drain: thumbnail commits and blob
/// completions. Both shutdown exit paths call this, so neither can lose a wait.
async fn wait_for_detached_tasks(
    thumbnail_tasks: &crate::ThumbnailTasks,
    complete_tasks: &crate::CompleteTasks,
) {
    thumbnail_tasks.wait().await;
    complete_tasks.wait().await;
}

/// Runs one shutdown to completion, abandoning it when `timeout` elapses and logging
/// the one expiry line both exit paths share. The drain inside it checkpoints rooms
/// before the compaction worker stops, so bounding it bounds that order as a whole.
async fn run_bounded_shutdown<F>(
    timeout: Duration,
    shutdown: F,
) -> Result<F::Output, tokio::time::error::Elapsed>
where
    F: Future,
{
    match tokio::time::timeout(timeout, shutdown).await {
        Ok(output) => Ok(output),
        Err(err) => {
            tracing::warn!(
                timeout_ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX),
                "shutdown timed out before sockets, rooms and workers finished"
            );
            Err(err)
        }
    }
}

async fn wait_for_shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}

/// Computes the capability list exposed in `/v1/auth/me`, login, and invite acceptance.
pub(crate) fn server_capabilities(
    has_media: bool,
    has_s3: bool,
    egress_enabled: bool,
) -> Vec<String> {
    let mut capabilities: Vec<String> =
        CAPABILITIES.iter().map(|name| (*name).to_owned()).collect();
    if has_media {
        capabilities.push("meetings".to_owned());
        capabilities.push("meetings.host".to_owned());
        capabilities.push("calls".to_owned());
        if has_s3 && egress_enabled {
            capabilities.push("meetings.recording".to_owned());
        }
    }
    capabilities
}

/// Registers every aggregate outbox handler for the server's dispatcher.
fn build_outbox_router() -> Result<OutboxRouter, OutboxRouterError> {
    let router = achilles_message::register_outbox_handlers(OutboxRouter::new())?;
    let router = achilles_meetings::register_outbox_handlers(router)?;
    router
        .register(Arc::new(
            achilles_workspace::share_links::ShareLinkOutboxHandler,
        ))?
        .register(Arc::new(crate::access_frames::PermissionRevokedHandler))?
        .register(Arc::new(crate::access_frames::AssetTrashedHandler))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shutdown_wait_waits_for_both_detached_counts() {
        use uuid::Uuid;

        let thumbnails = crate::ThumbnailTasks::default();
        let completions = crate::CompleteTasks::default();
        let thumbnail_holder = thumbnails.start(Uuid::now_v7()).unwrap();
        let completion_holder = completions.start((Uuid::now_v7(), Uuid::now_v7())).unwrap();
        let waiting = {
            let thumbnails = thumbnails.clone();
            let completions = completions.clone();
            tokio::spawn(async move { wait_for_detached_tasks(&thumbnails, &completions).await })
        };
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!waiting.is_finished(), "both counts still hold work");
        drop(thumbnail_holder);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            !waiting.is_finished(),
            "the completion wait is missing: shutdown finished under a running completion"
        );
        drop(completion_holder);
        tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .unwrap()
            .unwrap();

        // Reverse order: the completion ending first must not finish the wait either.
        let thumbnails = crate::ThumbnailTasks::default();
        let completions = crate::CompleteTasks::default();
        let thumbnail_holder = thumbnails.start(Uuid::now_v7()).unwrap();
        let completion_holder = completions.start((Uuid::now_v7(), Uuid::now_v7())).unwrap();
        let waiting = {
            let thumbnails = thumbnails.clone();
            let completions = completions.clone();
            tokio::spawn(async move { wait_for_detached_tasks(&thumbnails, &completions).await })
        };
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!waiting.is_finished(), "both counts still hold work");
        drop(completion_holder);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            !waiting.is_finished(),
            "the thumbnail wait is missing: shutdown finished under a running thumbnail"
        );
        drop(thumbnail_holder);
        tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn outbox_router_registers_conversation_meeting_and_share_link_handlers() {
        let router = build_outbox_router().unwrap();
        assert!(router.handler("conversation").is_some());
        assert!(router.handler("meeting").is_some());
        assert!(router.handler("workspace_share_link").is_some());
        assert!(router.handler("permission_tuple").is_some());
        assert!(router.handler("asset_access").is_some());
    }

    #[tokio::test]
    async fn bounded_shutdown_returns_after_the_timeout_when_the_drain_never_ends() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::Instant;

        let drain_started = Arc::new(AtomicBool::new(false));
        let started = Instant::now();
        let result = run_bounded_shutdown(Duration::from_millis(50), {
            let drain_started = Arc::clone(&drain_started);
            async move {
                drain_started.store(true, Ordering::SeqCst);
                std::future::pending::<()>().await
            }
        })
        .await;
        assert!(
            result.is_err(),
            "a drain that never ends must hit the bound"
        );
        assert!(
            drain_started.load(Ordering::SeqCst),
            "the drain started before the bound abandoned it"
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "the bounded path returned instead of waiting on the drain"
        );

        let finished = run_bounded_shutdown(Duration::from_secs(5), async { 7_u8 }).await;
        assert_eq!(finished.unwrap(), 7);
    }

    #[test]
    fn gateway_wait_is_the_budget_share_and_less_than_the_timeout() {
        let mut config = Config::from_lookup(|key| {
            (key == "DATABASE_URL").then(|| "postgres://u:p@127.0.0.1:1/db".to_owned())
        })
        .unwrap();
        for timeout in [
            Duration::from_millis(500),
            Duration::from_secs(1),
            Duration::from_secs(10),
            Duration::from_secs(120),
        ] {
            config.shutdown_timeout = timeout;
            let wait = gateway_wait(&config);
            assert_eq!(
                wait,
                crate::crdt::boot::shutdown_budget(timeout).0,
                "the gateway gets its budget share of {timeout:?}"
            );
            assert!(
                wait < timeout,
                "the gateway wait {wait:?} must stay below the whole timeout {timeout:?}, \
                 or a stuck socket starves the room checkpoints"
            );
        }
    }

    fn config_with_log_key(value: Option<&str>) -> Config {
        Config::from_lookup(|name| match name {
            "DATABASE_URL" => Some("postgres://u:p@127.0.0.1:1/db".to_owned()),
            "ACHILLES_RECORDING_LOG_KEY" => value.map(str::to_owned),
            _ => None,
        })
        .unwrap()
    }

    #[tokio::test]
    async fn a_bad_recording_log_key_stops_the_start_without_showing_the_value() {
        // "c2hvcnQ=" is valid base64, but not of 32 bytes.
        for bad in ["not-a-key-at-all", "c2hvcnQ="] {
            // A start that ignores the bad key serves on and runs into the time limit.
            let started = run(config_with_log_key(Some(bad)));
            let error = tokio::time::timeout(Duration::from_secs(30), started)
                .await
                .unwrap()
                .unwrap_err();
            assert!(matches!(error, ServerError::RecordingLogKey(_)), "{error}");
            let message = error.to_string();
            assert!(message.contains("ACHILLES_RECORDING_LOG_KEY"), "{message}");
            assert!(!message.contains(bad), "{message}");
        }
    }

    #[tokio::test]
    async fn the_rust_recorder_without_a_key_stops_the_start() {
        let mut config = config_with_log_key(None);
        config.recording_backend = RecordingBackend::Rust;
        let error = tokio::time::timeout(Duration::from_secs(30), run(config))
            .await
            .unwrap()
            .unwrap_err();
        assert!(
            matches!(error, ServerError::RecordingLogKeyMissing),
            "{error}"
        );
    }

    #[test]
    fn the_recording_log_key_is_optional() {
        let keyring = |value| recording_log_keyring(&config_with_log_key(value)).unwrap();
        assert!(keyring(None).is_none());
        assert!(keyring(Some("")).is_none());
        // 32 zero bytes.
        let good = format!("{}=", "A".repeat(43));
        assert!(keyring(Some(&good)).is_some());
    }

    #[test]
    fn server_capabilities_gates_meetings_and_recording_on_config() {
        for has_media in [false, true] {
            for has_s3 in [false, true] {
                for egress_enabled in [false, true] {
                    let caps = server_capabilities(has_media, has_s3, egress_enabled);
                    let has = |name: &str| caps.iter().any(|c| c == name);
                    assert_eq!(has("meetings"), has_media);
                    assert_eq!(has("meetings.host"), has_media);
                    assert_eq!(has("calls"), has_media);
                    assert_eq!(
                        has("meetings.recording"),
                        has_media && has_s3 && egress_enabled,
                        "media={has_media}, s3={has_s3}, egress_enabled={egress_enabled}"
                    );
                }
            }
        }
    }
}
