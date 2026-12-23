#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `store_export`, the one way an Office export reaches a person: who gets a file, what is
//! written down, how large it may be and what the answer holds. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`; the round trip through S3 also needs `TEST_S3_*`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_blobs::{
    BlobService, BoxFuture, ObjectStore, S3ObjectStore, StoreError, VerifiedObject, export_key,
};
use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_core::s3_config::S3Config;
use achilles_core::time::format_epoch_ms;
use achilles_office::format::OfficeFormat;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_server::office::exports::{DroppedFeature, OfficeExportView, store_export};
use achilles_server::render_error;
use achilles_workspace::assets::grants::AssetRole;
use achilles_workspace::assets::{CreateAssetInput, CreateGrant, GrantTarget};
use achilles_workspace::{WorkspaceCaller, WorkspaceHooks, WorkspaceService};
use bytes::Bytes;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;

const MIB: usize = 1_048_576;
const MEMBER_EMAIL: &str = "member@export.test";

/// What reached the store: where the buffer lives (not a copy of it), and how many export audit
/// rows another connection could already see.
#[derive(Clone, Debug)]
struct Written {
    key: String,
    buffer: (usize, usize),
    committed_audit_rows: i64,
}

struct RecordingStore {
    pool: PgPool,
    written: Mutex<Vec<Written>>,
    /// Runs once, inside the next write: what happens while a file is being stored.
    during_put: Mutex<Option<BoxFuture<'static, ()>>>,
}

impl RecordingStore {
    fn written(&self) -> Vec<Written> {
        self.written.lock().unwrap().clone()
    }
}

impl ObjectStore for RecordingStore {
    fn head<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async { Ok(None) })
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

    fn delete<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }

    fn put_with_content_disposition<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        _content_type: &'a str,
        _content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let meanwhile = self.during_put.lock().unwrap().take();
            if let Some(meanwhile) = meanwhile {
                meanwhile.await;
            }
            let committed_audit_rows = sqlx::query_scalar(
                "SELECT count(*) FROM audit_logs WHERE action = 'workspace.export_created'",
            )
            .fetch_one(&self.pool)
            .await
            .unwrap();
            self.written.lock().unwrap().push(Written {
                key: key.to_owned(),
                buffer: (bytes.as_ptr() as usize, bytes.len()),
                committed_audit_rows,
            });
            Ok(())
        })
    }
}

fn s3_config(endpoint: &str, timeout: Duration) -> S3Config {
    S3Config {
        endpoint: endpoint.to_owned(),
        public_endpoint: endpoint.to_owned(),
        bucket: "achilles-test".to_owned(),
        region: "us-east-1".to_owned(),
        access_key_id: "test-key".to_owned(),
        secret_access_key: "test-secret".to_owned(),
        timeout,
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        // Far under every export cap, so a cap taken from here shows.
        max_size_bytes: 1024,
    }
}

fn blob_service(pool: &PgPool, store: Arc<dyn ObjectStore>, config: S3Config) -> BlobService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    BlobService::new(pool.clone(), perm, store, config)
}

struct World {
    db: pg::TestDb,
    workspace: WorkspaceService,
    org: Uuid,
    owner: WorkspaceCaller,
    member: WorkspaceCaller,
    store: Arc<RecordingStore>,
    blobs: BlobService,
}

impl World {
    async fn new() -> Self {
        let db = pg::TestDb::new().await;
        let workspace = workspace_service(&db.pool);
        let org = org(&db.pool).await;
        let owner = person(&db.pool, org, OrgRole::Owner, "owner@export.test").await;
        let member = person(&db.pool, org, OrgRole::Member, MEMBER_EMAIL).await;
        let store = Arc::new(RecordingStore {
            pool: db.pool.clone(),
            written: Mutex::default(),
            during_put: Mutex::default(),
        });
        let config = s3_config("https://blobs.example.test", Duration::from_secs(30));
        let blobs = blob_service(&db.pool, store.clone(), config);
        Self {
            db,
            workspace,
            org,
            owner,
            member,
            store,
            blobs,
        }
    }

    async fn asset(&self, kind: AssetKind, title: &str) -> Uuid {
        let input = CreateAssetInput {
            kind,
            title: title.to_owned(),
            space_id: None,
        };
        self.workspace
            .create_asset(&self.owner, input)
            .await
            .unwrap()
            .id
    }

    /// Gives the member a viewer grant on `asset` and returns the grant's id.
    async fn share_with_member(&self, asset: Uuid) -> Uuid {
        let input = CreateGrant {
            target: GrantTarget::Email(format!("{}.{MEMBER_EMAIL}", self.org.simple())),
            role: AssetRole::Viewer,
            notify: false,
        };
        self.workspace
            .create_grant(&self.owner, asset, input)
            .await
            .unwrap()
            .grant
            .id
    }

    /// The actor, the object and the metadata of each export audit row.
    async fn audit_rows(&self) -> Vec<(Uuid, Uuid, String, Uuid, Value)> {
        sqlx::query_as(
            "SELECT org_id, actor_id, object_type, object_id, metadata FROM audit_logs \
             WHERE action = 'workspace.export_created' ORDER BY created_at, id",
        )
        .fetch_all(&self.db.pool)
        .await
        .unwrap()
    }

    /// Exports `asset` as `caller`, naming the file after the title.
    async fn export(
        &self,
        blobs: &BlobService,
        caller: &WorkspaceCaller,
        asset: Uuid,
        kind: AssetKind,
        format: OfficeFormat,
        bytes: Bytes,
    ) -> Result<OfficeExportView, ApiError> {
        let name = |title: &str| format!("{title}.{}", format.as_str());
        store_export(
            blobs,
            &self.workspace,
            caller,
            asset,
            kind,
            format,
            name,
            bytes,
            Vec::new(),
        )
        .await
    }

    async fn sheet_export(
        &self,
        caller: &WorkspaceCaller,
        asset: Uuid,
    ) -> Result<OfficeExportView, ApiError> {
        let bytes = Bytes::from_static(b"a,b\n");
        self.export(
            &self.blobs,
            caller,
            asset,
            AssetKind::Sheet,
            OfficeFormat::Csv,
            bytes,
        )
        .await
    }
}

fn workspace_service(pool: &PgPool) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let hooks = WorkspaceHooks::builder().build().unwrap();
    WorkspaceService::new(pool.clone(), perm, hooks)
}

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Export Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn person(pool: &PgPool, org: Uuid, role: OrgRole, email: &str) -> WorkspaceCaller {
    let user = Uuid::now_v7();
    let email = format!("{}.{email}", org.simple());
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Export Person', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
         VALUES ($1, $2, $3, $4, true)",
    )
    .bind(Uuid::now_v7())
    .bind(user)
    .bind(&email)
    .bind(achilles_auth::email::normalize(&email))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(user)
        .bind(match role {
            OrgRole::Owner => "owner",
            _ => "member",
        })
        .execute(pool)
        .await
        .unwrap();
    let tuples = org_role_tuples(org, user, role).unwrap();
    if !tuples.is_empty() {
        let ctx = AuditContext {
            actor: Actor::system(),
            request_id: None,
        };
        let mut tx = pool.begin().await.unwrap();
        PgTupleWriter::write(&mut tx, OrgId::new(org).unwrap(), &ctx, &tuples)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    WorkspaceCaller {
        user_id: user,
        org_id: org,
        role,
        request_id: Some(RequestId::from_header(Some("req-office-export"))),
    }
}

fn refused(result: Result<OfficeExportView, ApiError>) -> ApiError {
    result.expect_err("the export was let out")
}

fn now_ms() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    i64::try_from(since.as_millis()).unwrap()
}

#[tokio::test]
async fn an_export_is_audited_before_it_is_stored_and_answered_with_an_attachment_url() {
    let w = World::new().await;
    let sheet = w.asset(AssetKind::Sheet, "Office budget").await;
    let payload = Bytes::from(vec![b'x'; 64]);
    let buffer = (payload.as_ptr() as usize, payload.len());

    let before = now_ms();
    let view = store_export(
        &w.blobs,
        &w.workspace,
        &w.owner,
        sheet,
        AssetKind::Sheet,
        OfficeFormat::Csv,
        |title| format!("{title} - January.csv"),
        payload,
        Vec::new(),
    )
    .await
    .unwrap();

    let written = w.store.written();
    assert_eq!(written.len(), 1);
    assert_eq!(
        written[0].key,
        export_key(w.org, Uuid::parse_str(&view.id).unwrap())
    );
    assert_eq!(written[0].buffer, buffer, "the bytes were copied");
    assert_eq!(
        written[0].committed_audit_rows, 1,
        "the audit row was committed before the file was stored"
    );
    assert_eq!(
        w.audit_rows().await,
        [(
            w.org,
            w.owner.user_id,
            "asset".to_owned(),
            sheet,
            json!({"format": "csv"})
        )]
    );

    assert_eq!(view.format, "csv");
    assert_eq!(view.filename, "Office budget - January.csv");
    assert!(view.url.contains("X-Amz-Expires=300"), "{}", view.url);
    assert!(
        view.url.contains("response-content-disposition=attachment"),
        "{}",
        view.url
    );
    assert!(view.url_expires_at >= format_epoch_ms(before + 300_000));
    assert!(view.url_expires_at <= format_epoch_ms(now_ms() + 300_000));
    assert_eq!(
        serde_json::to_value(&view).unwrap(),
        json!({
            "id": view.id,
            "format": "csv",
            "filename": "Office budget - January.csv",
            "url": view.url,
            "urlExpiresAt": view.url_expires_at,
        }),
        "`dropped` is left out when nothing was dropped"
    );

    w.db.finish().await;
}

#[tokio::test]
async fn dropped_features_are_listed_when_there_are_some() {
    let w = World::new().await;
    let slide = w.asset(AssetKind::Slide, "Deck").await;

    let view = store_export(
        &w.blobs,
        &w.workspace,
        &w.owner,
        slide,
        AssetKind::Slide,
        OfficeFormat::Pptx,
        |title| format!("{title}.pptx"),
        Bytes::from_static(b"PK"),
        vec![DroppedFeature {
            feature: "charts".to_owned(),
            count: 3,
        }],
    )
    .await
    .unwrap();

    assert_eq!(
        serde_json::to_value(&view).unwrap()["dropped"],
        json!([{"feature": "charts", "count": 3}])
    );

    w.db.finish().await;
}

#[tokio::test]
async fn each_format_is_stored_up_to_its_cap_whatever_the_blob_maximum_and_413_past_it() {
    let w = World::new().await;
    // One zeroed buffer, sliced per case: no case copies it.
    let big = Bytes::from(vec![0_u8; 100 * MIB + 1]);
    let cases = [
        (AssetKind::Sheet, OfficeFormat::Csv, 50 * MIB),
        (AssetKind::Sheet, OfficeFormat::Xlsx, 100 * MIB),
        (AssetKind::Slide, OfficeFormat::Pptx, 100 * MIB),
        (AssetKind::Doc, OfficeFormat::Docx, 100 * MIB),
    ];
    for (index, (kind, format, cap)) in cases.into_iter().enumerate() {
        let asset = w.asset(kind, "Large").await;
        w.export(&w.blobs, &w.owner, asset, kind, format, big.slice(..cap))
            .await
            .unwrap_or_else(|err| panic!("{format:?} at its cap: {err}"));
        let err = refused(
            w.export(&w.blobs, &w.owner, asset, kind, format, big.slice(..=cap))
                .await,
        );
        assert_eq!(err.code(), ErrorCode::PayloadTooLarge, "{format:?}");
        assert_eq!(err.status(), 413);
        let written = w.store.written();
        assert_eq!(written.len(), index + 1, "{format:?} over its cap");
        assert_eq!(written[index].buffer.1, cap);
    }

    w.db.finish().await;
}

#[tokio::test]
async fn a_person_who_lost_access_in_between_gets_404_and_no_object() {
    let w = World::new().await;
    let sheet = w.asset(AssetKind::Sheet, "Shared").await;
    let grant = w.share_with_member(sheet).await;
    // A viewer may export.
    w.sheet_export(&w.member, sheet).await.unwrap();

    w.workspace
        .delete_grant(&w.owner, sheet, grant)
        .await
        .unwrap();

    let err = refused(w.sheet_export(&w.member, sheet).await);
    assert_eq!(err.code(), ErrorCode::NotFound);
    assert_eq!(err.status(), 404);
    assert_eq!(w.store.written().len(), 1, "nothing more was stored");
    assert_eq!(w.audit_rows().await.len(), 1, "no row for a refusal");

    w.db.finish().await;
}

#[tokio::test]
async fn access_removed_while_the_file_is_stored_is_404_and_no_url() {
    let w = World::new().await;
    let sheet = w.asset(AssetKind::Sheet, "Shared").await;
    let grant = w.share_with_member(sheet).await;
    let (pool, owner) = (w.db.pool.clone(), w.owner.clone());
    *w.store.during_put.lock().unwrap() = Some(Box::pin(async move {
        workspace_service(&pool)
            .delete_grant(&owner, sheet, grant)
            .await
            .unwrap();
    }));

    let err = refused(w.sheet_export(&w.member, sheet).await);
    assert_eq!(err.code(), ErrorCode::NotFound);
    assert_eq!(err.status(), 404);
    // The object waits for the sweep; the one row is the judgement before the store.
    assert_eq!(w.store.written().len(), 1);
    assert_eq!(w.audit_rows().await.len(), 1);

    w.db.finish().await;
}

#[tokio::test]
async fn a_file_trashed_while_it_is_stored_is_404_and_no_url() {
    let w = World::new().await;
    let sheet = w.asset(AssetKind::Sheet, "Going").await;
    let (pool, owner) = (w.db.pool.clone(), w.owner.clone());
    *w.store.during_put.lock().unwrap() = Some(Box::pin(async move {
        workspace_service(&pool)
            .trash_asset(&owner, sheet)
            .await
            .unwrap();
    }));

    let err = refused(w.sheet_export(&w.owner, sheet).await);
    assert_eq!(err.code(), ErrorCode::NotFound);
    assert_eq!(err.status(), 404);
    assert_eq!(w.store.written().len(), 1);
    assert_eq!(w.audit_rows().await.len(), 1);

    w.db.finish().await;
}

#[tokio::test]
async fn a_membership_deactivated_after_the_session_was_read_stores_nothing() {
    let w = World::new().await;
    let sheet = w.asset(AssetKind::Sheet, "Shared").await;
    w.share_with_member(sheet).await;
    w.sheet_export(&w.member, sheet).await.unwrap();

    // The grant, its tuples and the caller built before stay: only the membership row says no.
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(w.org)
        .bind(w.member.user_id)
        .execute(&w.db.pool)
        .await
        .unwrap();

    let err = refused(w.sheet_export(&w.member, sheet).await);
    assert_eq!(err.code(), ErrorCode::PermissionDenied);
    assert_eq!(err.status(), 403);
    assert_eq!(w.store.written().len(), 1, "nothing more was stored");
    assert_eq!(w.audit_rows().await.len(), 1, "no row for a refusal");

    w.db.finish().await;
}

#[tokio::test]
async fn another_kind_the_trash_and_another_organization_are_404() {
    let w = World::new().await;
    let doc = w.asset(AssetKind::Doc, "Not a sheet").await;
    let trashed = w.asset(AssetKind::Sheet, "Trashed").await;
    w.workspace.trash_asset(&w.owner, trashed).await.unwrap();
    let sheet = w.asset(AssetKind::Sheet, "Theirs").await;
    let other_org = org(&w.db.pool).await;
    let outsider = person(&w.db.pool, other_org, OrgRole::Owner, "other@export.test").await;

    for (who, asset) in [(&w.owner, doc), (&w.owner, trashed), (&outsider, sheet)] {
        let err = refused(w.sheet_export(who, asset).await);
        assert_eq!(err.code(), ErrorCode::NotFound);
    }
    assert!(w.store.written().is_empty());
    assert!(w.audit_rows().await.is_empty());

    w.db.finish().await;
}

#[tokio::test]
async fn nothing_is_stored_when_the_audit_row_cannot_be_written() {
    let w = World::new().await;
    let sheet = w.asset(AssetKind::Sheet, "Unrecorded").await;
    for statement in [
        "CREATE FUNCTION refuse_export_audit() RETURNS trigger LANGUAGE plpgsql \
         AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$",
        "CREATE TRIGGER refuse_export_audit BEFORE INSERT ON audit_logs FOR EACH ROW \
         WHEN (NEW.action = 'workspace.export_created') \
         EXECUTE FUNCTION refuse_export_audit()",
    ] {
        sqlx::query(statement).execute(&w.db.pool).await.unwrap();
    }

    let err = refused(w.sheet_export(&w.owner, sheet).await);
    assert_eq!(err.code(), ErrorCode::Internal);
    assert!(w.store.written().is_empty());

    w.db.finish().await;
}

#[tokio::test]
async fn the_twenty_first_export_in_a_window_is_429_with_retry_after() {
    let w = World::new().await;
    let sheet = w.asset(AssetKind::Sheet, "Busy").await;
    for _ in 0..achilles_blobs::EXPORT_PUT_LIMIT {
        w.sheet_export(&w.owner, sheet).await.unwrap();
    }

    let err = refused(w.sheet_export(&w.owner, sheet).await);
    assert_eq!(err.code(), ErrorCode::RateLimited);
    assert_eq!(err.status(), 429);
    assert!(err.retry_after().is_some_and(|seconds| seconds >= 1));

    w.db.finish().await;
}

/// The address of a port nothing listens on.
async fn closed_endpoint() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    format!("http://{}", listener.local_addr().unwrap())
}

#[tokio::test]
async fn a_store_that_does_not_answer_is_503_with_retry_after() {
    let w = World::new().await;
    let sheet = w.asset(AssetKind::Sheet, "Unstored").await;
    // One endpoint refuses the connection; the other takes it and never answers.
    let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let silent_endpoint = format!("http://{}", silent.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let mut open = Vec::new();
        loop {
            open.push(silent.accept().await.unwrap());
        }
    });

    for endpoint in [closed_endpoint().await, silent_endpoint] {
        let config = s3_config(&endpoint, Duration::from_millis(500));
        let store = Arc::new(S3ObjectStore::new(&config).unwrap());
        let blobs = blob_service(&w.db.pool, store, config);
        let bytes = Bytes::from_static(b"a,b\n");
        let err = refused(
            w.export(
                &blobs,
                &w.owner,
                sheet,
                AssetKind::Sheet,
                OfficeFormat::Csv,
                bytes,
            )
            .await,
        );
        assert_eq!(err.code(), ErrorCode::Unavailable, "{endpoint}");
        assert_eq!(err.status(), 503);
        let response = render_error(&err, &RequestId::from_header(Some("req-office-export")));
        assert_eq!(response.headers().get("retry-after").unwrap(), "5");
    }
    server.abort();
    // The accepted gap: each attempt left its audit row, without a file.
    assert_eq!(w.audit_rows().await.len(), 2);

    w.db.finish().await;
}

#[tokio::test]
async fn a_title_with_characters_a_filename_must_not_have_still_exports() {
    let w = World::new().await;
    let sheet = w.asset(AssetKind::Sheet, "Q3/Q4 \\ plan").await;
    let view = store_export(
        &w.blobs,
        &w.workspace,
        &w.owner,
        sheet,
        AssetKind::Sheet,
        OfficeFormat::Csv,
        // A sheet's name is not the title and may hold anything.
        |title| format!("{title} - a/b\tc\n.csv"),
        Bytes::from_static(b"a\n"),
        Vec::new(),
    )
    .await
    .unwrap();
    assert_eq!(view.filename, "Q3-Q4 - plan - a-b-c-.csv");

    let long = w.asset(AssetKind::Sheet, &"é".repeat(255)).await;
    let view = store_export(
        &w.blobs,
        &w.workspace,
        &w.owner,
        long,
        AssetKind::Sheet,
        OfficeFormat::Csv,
        |title| format!("{title} - January.csv"),
        Bytes::from_static(b"a\n"),
        Vec::new(),
    )
    .await
    .unwrap();
    assert_eq!(view.filename, format!("{}.csv", "é".repeat(251)));

    w.db.finish().await;
}

/// `TEST_S3_*`, or `None` to skip; never a silent skip in CI.
fn real_s3_config() -> Option<S3Config> {
    let value = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
    let found = (
        value("TEST_S3_ENDPOINT"),
        value("TEST_S3_BUCKET"),
        value("TEST_S3_ACCESS_KEY_ID"),
        value("TEST_S3_SECRET_ACCESS_KEY"),
    );
    let (Some(endpoint), Some(bucket), Some(access_key_id), Some(secret_access_key)) = found else {
        assert!(
            value("CI").is_none_or(|v| v == "false"),
            "TEST_S3_* must be set in CI"
        );
        eprintln!("skipping the S3 round trip: TEST_S3_* is not set");
        return None;
    };
    Some(S3Config {
        bucket,
        access_key_id,
        secret_access_key,
        ..s3_config(&endpoint, Duration::from_secs(60))
    })
}

/// The status, the lowercased headers and the body of a `GET` of `url`.
async fn get(url: &str) -> (String, String, Vec<u8>) {
    let rest = url.strip_prefix("http://").expect("an http test endpoint");
    let (host, path) = rest.split_at(rest.find('/').unwrap());
    let mut stream = TcpStream::connect(host).await.unwrap();
    let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8(raw[..end].to_vec()).unwrap();
    let (status, headers) = head.split_once("\r\n").unwrap();
    (
        status.to_owned(),
        headers.to_ascii_lowercase(),
        raw[end + 4..].to_vec(),
    )
}

#[tokio::test]
async fn a_large_export_downloads_from_real_s3_as_an_attachment() {
    let Some(config) = real_s3_config() else {
        return;
    };
    let w = World::new().await;
    let doc = w.asset(AssetKind::Doc, "Report").await;
    let store = Arc::new(S3ObjectStore::new(&config).unwrap());
    let blobs = blob_service(&w.db.pool, store.clone(), config);
    // The full OOXML cap, far over the configured blob maximum of 1 KiB.
    let payload = Bytes::from(vec![7_u8; 100 * MIB]);

    let view = w
        .export(
            &blobs,
            &w.owner,
            doc,
            AssetKind::Doc,
            OfficeFormat::Docx,
            payload.clone(),
        )
        .await
        .unwrap();

    let (status, headers, body) = get(&view.url).await;
    assert!(status.contains("200"), "{status}");
    assert!(
        headers.contains("content-disposition: attachment; filename=\"report.docx\""),
        "{headers}"
    );
    assert!(body == payload, "the downloaded bytes differ");

    let key = export_key(w.org, Uuid::parse_str(&view.id).unwrap());
    store.delete(&key).await.unwrap();
    w.db.finish().await;
}
