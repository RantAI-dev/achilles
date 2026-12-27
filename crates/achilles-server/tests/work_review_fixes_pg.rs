#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Integration tests for PR 507 Work code-review fixes against real PostgreSQL and the
//! in-process Axum router. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashSet;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::config::{AppEnv, WebConfig};
use achilles_notify::{
    NotificationEvent, NotificationPublisher, NotificationRegistry, NotificationSource,
};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::{
    AppState, AuthState, CAPABILITIES, ChatState, NotificationsState, OrgState, ProbeError,
    ReadinessProbe, WsState, build_app_for_env,
};
use achilles_workspace::WorkspaceHooks;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use pg::TestDb;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";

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
    ) -> achilles_realtime::BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
        Box::pin(async { Ok(HashSet::new()) })
    }
}

struct NoopPublisher;
impl NotificationPublisher for NoopPublisher {
    fn publish_to_user(&self, _org_id: Uuid, _user_id: Uuid, _event: NotificationEvent) {}
}

struct NoopSource;
impl NotificationSource for NoopSource {
    fn key(&self) -> &'static str {
        "noop"
    }
    fn event_types(&self) -> &'static [&'static str] {
        &[]
    }
    fn on_event<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _event: &'a achilles_notify::SourceEvent<'a>,
    ) -> achilles_notify::BoxFuture<
        'a,
        Result<Vec<achilles_notify::SourceAction>, achilles_notify::SourceError>,
    > {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn visible<'a>(
        &'a self,
        _viewer: &'a achilles_notify::Viewer,
        targets: &'a [achilles_notify::TargetRef],
    ) -> achilles_notify::BoxFuture<'a, Result<Vec<bool>, achilles_notify::SourceError>> {
        Box::pin(async move { Ok(vec![false; targets.len()]) })
    }
}

struct Env {
    db: TestDb,
    pool: PgPool,
    auth: Arc<AuthService>,
    app: Router,
    org_id: Uuid,
    owner: User,
}

#[derive(Clone)]
struct User {
    id: Uuid,
    cookie: String,
}

fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

impl Env {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let pool = db.pool.clone();
        let auth = Arc::new(AuthService::new(
            pool.clone(),
            Arc::new(LogOnly),
            AuthSettings {
                web_origin: WEB_ORIGIN.to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let capabilities: Vec<String> = CAPABILITIES.iter().map(|s| (*s).to_owned()).collect();
        let auth_state = AuthState::new(
            Arc::clone(&auth),
            WebConfig {
                cors_allowed_origins: Vec::new(),
                web_origin: WEB_ORIGIN.to_owned(),
                trusted_proxies: Vec::new(),
            },
            false,
            Duration::from_secs(3600),
        )
        .with_capabilities(capabilities);
        let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
        let org = OrgState::new(auth_state.clone(), pool.clone(), Arc::clone(&perm))
            .with_workspace_hooks(WorkspaceHooks::default());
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
        let ws = WsState::new(auth_state.clone(), gateway, tickets, Vec::new());
        let chat = ChatState::new(
            auth_state.clone(),
            pool.clone(),
            Arc::clone(&perm),
            Arc::new(Notify::new()),
            None,
        );
        let registry = Arc::new(
            NotificationRegistry::new()
                .register(Arc::new(NoopSource))
                .unwrap(),
        );
        let notifications = NotificationsState::new(
            auth_state.clone(),
            pool.clone(),
            registry,
            Arc::new(NoopPublisher),
        );
        let app = build_app_for_env(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            org,
            None,
            ws,
            chat,
            notifications,
            AppEnv::Test,
            None,
        );
        let mut tx = pool.begin().await.unwrap();
        let created = create_org_with_owner(
            &mut tx,
            &auth,
            OrgCreation::Bootstrap,
            Uuid::now_v7(),
            "Acme",
            Uuid::now_v7(),
            "owner@acme.test",
            "Owner",
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        let token = created.link.rsplit_once("/invite/").unwrap().1.to_owned();
        let session = auth
            .accept_invite(&token, PASSWORD, None, &client())
            .await
            .unwrap();
        Self {
            db,
            pool,
            auth,
            app,
            org_id: session.me.organization.id,
            owner: User {
                id: session.me.user.id,
                cookie: format!("achilles_session={}", session.token),
            },
        }
    }

    async fn finish(self) {
        self.db.finish().await;
    }

    async fn invite(&self, email: &str, role: OrgRole) -> User {
        let mut tx = self.pool.begin().await.unwrap();
        let prepared = self
            .auth
            .prepare_invite(
                &mut tx,
                NewInvite {
                    org_id: self.org_id,
                    email: email.to_owned(),
                    display_name: email.to_owned(),
                    role,
                    invited_by: Some(self.owner.id),
                },
            )
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let token = prepared.link.rsplit_once("/invite/").unwrap().1;
        let session = self
            .auth
            .accept_invite(token, PASSWORD, None, &client())
            .await
            .unwrap();
        User {
            id: session.me.user.id,
            cookie: format!("achilles_session={}", session.token),
        }
    }

    async fn req(
        &self,
        user: &User,
        method: &str,
        uri: &str,
        body: Option<Value>,
        key: Option<&str>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::COOKIE, &user.cookie)
            .header(header::ORIGIN, WEB_ORIGIN);
        if method == "POST" || method == "PUT" || method == "PATCH" {
            let k = key
                .map(str::to_owned)
                .unwrap_or_else(|| Uuid::now_v7().to_string());
            builder = builder.header("idempotency-key", k);
        }
        let req = match body {
            Some(v) => builder
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(v.to_string()))
                .unwrap(),
            None => builder.body(Body::empty()).unwrap(),
        };
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, json)
    }

    async fn post(&self, user: &User, uri: &str, body: Value) -> (StatusCode, Value) {
        self.req(user, "POST", uri, Some(body), None).await
    }

    async fn get(&self, user: &User, uri: &str) -> (StatusCode, Value) {
        self.req(user, "GET", uri, None, None).await
    }

    async fn patch(&self, user: &User, uri: &str, body: Value) -> (StatusCode, Value) {
        self.req(user, "PATCH", uri, Some(body), None).await
    }

    async fn delete(&self, user: &User, uri: &str) -> (StatusCode, Value) {
        self.req(user, "DELETE", uri, None, None).await
    }
}

fn error_code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

#[tokio::test]
async fn item1_purge_linked_workspace_asset_and_unlink_trashed_file() {
    let env = Env::new().await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;
    let guest = env.invite("guest@acme.test", OrgRole::Guest).await;

    let (st, prod) = env
        .post(
            &env.owner,
            "/v1/products",
            json!({
                "name": "Core",
                "vision": "",
                "audience": "",
                "visibility": "company",
                "ownerId": env.owner.id,
                "memberIds": []
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let prod_id = prod["id"].as_str().unwrap();

    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "PRG",
                "name": "Purge Test",
                "description": "",
                "color": "#2563eb",
                "visibility": "private",
                "leadId": env.owner.id,
                "ownerTeamId": null,
                "memberIds": [guest.id],
                "targetOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let proj_id = proj["id"].as_str().unwrap();

    // 1a. Purge a Workspace file linked to BOTH product and project -> must return 204, not 500.
    let (st, asset1) = env
        .post(
            &env.owner,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "To purge" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let asset1_id = asset1["id"].as_str().unwrap();
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-contexts/product/{prod_id}/documents"),
            json!({ "assetId": asset1_id, "expectedVersion": 1 }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-contexts/project/{proj_id}/documents"),
            json!({ "assetId": asset1_id, "expectedVersion": 1 }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/workspace/assets/{asset1_id}/trash"),
            json!({}),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (purge_status, _) = env
        .delete(&env.owner, &format!("/v1/workspace/assets/{asset1_id}"))
        .await;
    assert_eq!(purge_status, StatusCode::NO_CONTENT);

    // 1b. Unlink a trashed file without Workspace access to the file.
    let (st, asset2) = env
        .post(
            &env.owner,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "Private trashed doc" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let asset2_id = asset2["id"].as_str().unwrap();
    let (st, prod_link) = env
        .post(
            &env.owner,
            &format!("/v1/work-contexts/product/{prod_id}/documents"),
            json!({ "assetId": asset2_id, "expectedVersion": 2 }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let prod_link_id = prod_link["id"].as_str().unwrap();
    let (st, proj_link) = env
        .post(
            &env.owner,
            &format!("/v1/work-contexts/project/{proj_id}/documents"),
            json!({ "assetId": asset2_id, "expectedVersion": 2 }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let proj_link_id = proj_link["id"].as_str().unwrap();

    // While active & unshared, member without asset access still gets 404.
    let (st, body) = env
        .delete(
            &member,
            &format!("/v1/work-contexts/product/{prod_id}/documents/{prod_link_id}"),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(error_code(&body), "not_found");

    // Owner moves asset2 to Trash.
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/workspace/assets/{asset2_id}/trash"),
            json!({}),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Guest (cannot manage project documents) still gets 403 permission_denied.
    let (st, body) = env
        .delete(
            &guest,
            &format!("/v1/work-contexts/project/{proj_id}/documents/{proj_link_id}"),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");

    // Member (can manage company product documents, no Trash access to owner's My Drive file) succeeds!
    assert_eq!(
        env.delete(
            &member,
            &format!("/v1/work-contexts/product/{prod_id}/documents/{prod_link_id}"),
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    env.finish().await;
}

#[tokio::test]
async fn item2_delete_team_detaches_work_and_blocks_open_requests() {
    let env = Env::new().await;
    let lead = env.invite("lead@acme.test", OrgRole::Member).await;
    let teammate = env.invite("teammate@acme.test", OrgRole::Member).await;
    let outsider = env.invite("outsider@acme.test", OrgRole::Member).await;

    let (st, team) = env
        .post(
            &env.owner,
            "/v1/teams",
            json!({
                "handle": "platform",
                "name": "Platform",
                "description": "",
                "leadId": lead.id,
                "memberIds": [lead.id, teammate.id],
                "autoSpace": false
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let team_id = team["id"].as_str().unwrap();

    // Team-visibility project owned by this team.
    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "PLT",
                "name": "Platform Core",
                "description": "",
                "color": "#2563eb",
                "visibility": "team",
                "leadId": lead.id,
                "ownerTeamId": team_id,
                "memberIds": [],
                "targetOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let proj_id = proj["id"].as_str().unwrap();

    // Work item assigned to this team.
    let (st, item) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Team task",
                "typeKey": "task",
                "projectId": proj_id,
                "teamId": team_id,
                "parentId": null,
                "assigneeId": lead.id,
                "priority": "medium",
                "startOn": null,
                "dueOn": null,
                "publishOn": null,
                "productIds": [],
                "featureIds": [],
                "fieldValues": {}
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let item_id = item["id"].as_str().unwrap();
    let item_ver_before = item["version"].as_i64().unwrap();

    // Active roster link + ended roster link (both have participants & roster history).
    let (st, prod) = env
        .post(
            &env.owner,
            "/v1/products",
            json!({
                "name": "Platform Prod",
                "vision": "",
                "audience": "",
                "visibility": "company",
                "ownerId": env.owner.id,
                "memberIds": []
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let prod_id = prod["id"].as_str().unwrap();

    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/projects/{proj_id}/teams"),
            json!({
                "teamId": team_id,
                "responsibility": "Owner",
                "contactId": lead.id,
                "participants": [{ "userId": lead.id, "roleLabel": "Lead" }]
            }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/products/{prod_id}/teams"),
            json!({
                "teamId": team_id,
                "responsibility": "Support",
                "contactId": lead.id,
                "participants": [{ "userId": lead.id, "roleLabel": "Lead" }]
            }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.delete(
            &env.owner,
            &format!("/v1/products/{prod_id}/teams/{team_id}?expectedVersion=1"),
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );

    // Open work request routed to the team blocks delete with 409 team_has_open_requests.
    let (st, open_req) = env
        .post(
            &outsider,
            "/v1/work-requests",
            json!({
                "title": "Need cluster quota",
                "description": "",
                "projectId": null,
                "destinationTeamId": team_id,
                "priority": "medium",
                "sourceKind": null,
                "sourceId": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let open_req_id = open_req["id"].as_str().unwrap();

    let (st, body) = env
        .delete(&env.owner, &format!("/v1/teams/{team_id}"))
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "team_has_open_requests");

    // Decline the work request -> now finished.
    assert_eq!(
        env.post(
            &lead,
            &format!("/v1/work-requests/{open_req_id}/decide"),
            json!({
                "expectedVersion": 1,
                "decision": "decline",
                "assigneeId": null,
                "projectId": null,
                "destinationTeamId": null,
                "priority": null,
                "reason": "Out of scope",
                "duplicateOfId": null
            }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Pending approval step referencing the team (on a request with no destinationTeamId) blocks 409!
    let (st, svc_req) = env
        .post(
            &outsider,
            "/v1/requests",
            json!({
                "serviceId": "time_off",
                "title": "PTO",
                "description": "",
                "projectId": null,
                "destinationTeamId": null,
                "approvers": [{ "name": "Team review", "approverId": null, "teamId": team_id }]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let svc_req_id = svc_req["id"].as_str().unwrap();
    let step_id = svc_req["steps"][0]["id"].as_str().unwrap();

    let (st, body) = env
        .delete(&env.owner, &format!("/v1/teams/{team_id}"))
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "team_has_open_requests");

    // Approve the step (time_off has fulfillment_mode='none' -> immediately resolved/finished).
    assert_eq!(
        env.post(
            &lead,
            &format!("/v1/requests/{svc_req_id}/decisions"),
            json!({
                "stepId": step_id,
                "expectedVersion": 1,
                "decision": "approve",
                "reason": "Approved"
            }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Now delete succeeds with 204!
    assert_eq!(
        env.delete(&env.owner, &format!("/v1/teams/{team_id}"))
            .await
            .0,
        StatusCode::NO_CONTENT
    );

    // Project ownerTeamId cleared; visibility='team' does NOT broaden access to outsider or former member.
    let (st, proj_after) = env.get(&lead, "/v1/projects").await;
    assert_eq!(st, StatusCode::OK);
    let p = proj_after["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"].as_str() == Some(proj_id))
        .unwrap();
    assert_eq!(p["ownerTeamId"], Value::Null);
    assert!(p["version"].as_i64().unwrap() > 1);
    assert_eq!(
        env.get(&outsider, &format!("/v1/projects/{proj_id}/controls"))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        env.get(&teammate, &format!("/v1/projects/{proj_id}/controls"))
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    // Work item teamId cleared, version bumped, and history recorded.
    let (st, item_after) = env.get(&lead, &format!("/v1/work-items/{item_id}")).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(item_after["teamId"], Value::Null);
    assert_eq!(item_after["version"].as_i64().unwrap(), item_ver_before + 1);
    let (st, hist) = env
        .get(&lead, &format!("/v1/work-items/{item_id}/history"))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        hist["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h["version"].as_i64() == Some(item_ver_before + 1)),
        "clearing team_id records a history row matching the bumped version"
    );

    // Finished requests and steps kept intact with cleared team references.
    let (st, finished_work_req) = env
        .get(&env.owner, &format!("/v1/requests/{open_req_id}"))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(finished_work_req["destinationTeamId"], Value::Null);
    let (st, finished_svc_req) = env
        .get(&env.owner, &format!("/v1/requests/{svc_req_id}"))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(finished_svc_req["steps"][0]["teamId"], Value::Null);
    env.finish().await;
}

#[tokio::test]
async fn item3_kr_metrics_and_observations_require_goal_edit_and_refuse_closed_goal() {
    let env = Env::new().await;
    let kr_owner = env.invite("kr-owner@acme.test", OrgRole::Member).await;
    let metric_owner = env.invite("metric-owner@acme.test", OrgRole::Member).await;
    let reader = env.invite("reader@acme.test", OrgRole::Member).await;

    let (st, priv_prod) = env
        .post(
            &env.owner,
            "/v1/products",
            json!({
                "name": "Secret Prod",
                "vision": "",
                "audience": "",
                "visibility": "private",
                "ownerId": env.owner.id,
                "memberIds": []
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, priv_goal) = env
        .post(
            &env.owner,
            "/v1/goals",
            json!({
                "title": "Secret Goal",
                "periodLabel": "2026-Q4",
                "startsOn": "2026-10-01",
                "endsOn": "2026-12-31",
                "status": "active",
                "keyResults": [{ "title": "Private KR" }],
                "productIds": [priv_prod["id"]]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let priv_kr_id = priv_goal["keyResults"][0]["id"].as_str().unwrap();

    let (st, pub_goal) = env
        .post(
            &env.owner,
            "/v1/goals",
            json!({
                "title": "Company Goal",
                "periodLabel": "2026-Q4",
                "startsOn": "2026-10-01",
                "endsOn": "2026-12-31",
                "status": "active",
                "keyResults": [{ "title": "Public KR", "ownerId": kr_owner.id }]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let pub_goal_id = pub_goal["id"].as_str().unwrap();
    let pub_kr_id = pub_goal["keyResults"][0]["id"].as_str().unwrap();

    // Unreadable goal -> 404 not_found.
    let (st, body) = env
        .post(
            &reader,
            "/v1/metrics",
            json!({
                "name": "Hidden KR metric",
                "unit": "number",
                "direction": "higher_is_better",
                "baseline": 0.0,
                "target": 10.0,
                "keyResultId": priv_kr_id
            }),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(error_code(&body), "not_found");

    // Readable goal: neither KR owner nor reader may add a metric to a KR (goal edit right required).
    for non_editor in [&kr_owner, &reader] {
        let (st, body) = env
            .post(
                non_editor,
                "/v1/metrics",
                json!({
                    "name": "Unauthorized KR metric",
                    "unit": "number",
                    "direction": "higher_is_better",
                    "baseline": 0.0,
                    "target": 10.0,
                    "keyResultId": pub_kr_id
                }),
            )
            .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
        assert_eq!(error_code(&body), "permission_denied");
    }

    // Goal owner creates metric assigned to a distinct metric_owner.
    let (st, metric) = env
        .post(
            &env.owner,
            "/v1/metrics",
            json!({
                "name": "Latency",
                "unit": "number",
                "direction": "lower_is_better",
                "baseline": 500.0,
                "target": 200.0,
                "ownerId": metric_owner.id,
                "keyResultId": pub_kr_id
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let metric_id = metric["id"].as_str().unwrap();

    // KR owner (does not own goal or metric) CAN record progress.
    let (st, obs_kr) = env
        .post(
            &kr_owner,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 300.0, "observedOn": "2026-12-09" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let obs_kr_id = obs_kr["id"].as_str().unwrap();

    // Metric owner (does not own goal or KR) CAN record progress / corrections.
    let (st, obs_metric) = env
        .post(
            &metric_owner,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 250.0, "observedOn": "2026-12-10", "supersedesId": obs_kr_id }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let obs_id = obs_metric["id"].as_str().unwrap();

    // Plain reader without a role gets 403 permission_denied.
    let (st, body) = env
        .post(
            &reader,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 240.0, "observedOn": "2026-12-10" }),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");

    // Close the goal.
    assert_eq!(
        env.patch(
            &env.owner,
            &format!("/v1/goals/{pub_goal_id}"),
            json!({ "expectedVersion": 1, "status": "closed" }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Goal update, new KR metric, and recording/correcting observations on closed goal all fail with 409 conflict.
    let (st, body) = env
        .patch(
            &env.owner,
            &format!("/v1/goals/{pub_goal_id}"),
            json!({ "expectedVersion": 2, "title": "Edited" }),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "conflict");

    let (st, body) = env
        .post(
            &env.owner,
            "/v1/metrics",
            json!({
                "name": "Closed goal metric",
                "unit": "number",
                "direction": "higher_is_better",
                "baseline": 0.0,
                "target": 10.0,
                "keyResultId": pub_kr_id
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "conflict");

    for actor in [&kr_owner, &metric_owner, &env.owner] {
        let (st, body) = env
            .post(
                actor,
                &format!("/v1/metrics/{metric_id}/observations"),
                json!({ "value": 150.0, "observedOn": "2026-12-11", "supersedesId": obs_id }),
            )
            .await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(error_code(&body), "conflict");
    }

    // Reader without a role still gets 403 on a closed goal.
    let (st, body) = env
        .post(
            &reader,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 150.0, "observedOn": "2026-12-11" }),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");
    env.finish().await;
}

#[tokio::test]
async fn item4_deliverables_and_handover_require_no_open_subtasks() {
    let env = Env::new().await;
    let admin = env.invite("admin@acme.test", OrgRole::Admin).await;

    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "SUB",
                "name": "Subtasks",
                "description": "",
                "color": "#2563eb",
                "visibility": "company",
                "leadId": env.owner.id,
                "ownerTeamId": null,
                "memberIds": [],
                "targetOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let proj_id = proj["id"].as_str().unwrap();

    let (st, story) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Story",
                "typeKey": "story",
                "projectId": proj_id,
                "teamId": null,
                "parentId": null,
                "assigneeId": env.owner.id,
                "priority": "medium",
                "startOn": null,
                "dueOn": null,
                "publishOn": null,
                "productIds": [],
                "featureIds": [],
                "fieldValues": {}
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let story_id = story["id"].as_str().unwrap();

    let (st, sub) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Subtask",
                "typeKey": "subtask",
                "projectId": proj_id,
                "teamId": null,
                "parentId": story_id,
                "assigneeId": env.owner.id,
                "priority": "medium",
                "startOn": null,
                "dueOn": null,
                "publishOn": null,
                "productIds": [],
                "featureIds": [],
                "fieldValues": {}
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let sub_id = sub["id"].as_str().unwrap();

    // Finish subtask (in_progress -> in_review -> done), then finish story -> deliverableDone == 1.
    for (ver, cat) in [(1, "in_progress"), (2, "in_review"), (3, "done")] {
        assert_eq!(
            env.post(
                &env.owner,
                &format!("/v1/work-items/{sub_id}/transition"),
                json!({ "expectedVersion": ver, "category": cat }),
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    for (ver, cat) in [(1, "in_progress"), (2, "in_review"), (3, "done")] {
        assert_eq!(
            env.post(
                &env.owner,
                &format!("/v1/work-items/{story_id}/transition"),
                json!({ "expectedVersion": ver, "category": cat }),
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    let (_, controls) = env
        .get(&env.owner, &format!("/v1/projects/{proj_id}/controls"))
        .await;
    assert_eq!(controls["deliverableTotal"], 1);
    assert_eq!(controls["deliverableDone"], 1);
    assert_eq!(controls["health"], "complete");

    // Reopen subtask -> story stays done, deliverableDone drops to 0, handover fails with 409!
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{sub_id}/transition"),
            json!({ "expectedVersion": 4, "category": "in_review", "reason": "Regression" }),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (_, story_now) = env
        .get(&env.owner, &format!("/v1/work-items/{story_id}"))
        .await;
    assert_eq!(story_now["category"], "done");
    let (_, controls) = env
        .get(&env.owner, &format!("/v1/projects/{proj_id}/controls"))
        .await;
    assert_eq!(controls["deliverableTotal"], 1);
    assert_eq!(controls["deliverableDone"], 0);
    assert_ne!(controls["health"], "complete");

    let handover_body = json!({
        "recipientId": admin.id,
        "summary": "Done",
        "proof": "Proof",
        "riskAcceptanceNote": null,
        "reviewOn": null
    });
    let (st, body) = env
        .post(
            &env.owner,
            &format!("/v1/projects/{proj_id}/handovers"),
            handover_body.clone(),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "conflict");

    // Mark subtask done -> submit handover -> reopen subtask -> accept handover fails 409!
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{sub_id}/transition"),
            json!({ "expectedVersion": 5, "category": "done" }),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st, ho) = env
        .post(
            &env.owner,
            &format!("/v1/projects/{proj_id}/handovers"),
            handover_body,
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let ho_id = ho["id"].as_str().unwrap();

    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{sub_id}/transition"),
            json!({ "expectedVersion": 6, "category": "in_review", "reason": "Found regression" }),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st, body) = env
        .post(
            &admin,
            &format!("/v1/handovers/{ho_id}/decide"),
            json!({ "expectedVersion": 1, "decision": "accept", "reason": null }),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "conflict");
    env.finish().await;
}

#[tokio::test]
async fn item5_reverse_lookup_include_parts_paginates_and_enforces_acl() {
    let env = Env::new().await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;

    let (st, room) = env
        .post(
            &env.owner,
            "/v1/conversations",
            json!({ "kind": "channel", "name": "work-room", "memberIds": [member.id] }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let room_id = room["id"].as_str().unwrap();
    let (_, m1) = env
        .post(
            &env.owner,
            &format!("/v1/conversations/{room_id}/messages"),
            json!({ "body": "m1" }),
        )
        .await;
    let (_, m2) = env
        .post(
            &env.owner,
            &format!("/v1/conversations/{room_id}/messages"),
            json!({ "body": "m2" }),
        )
        .await;
    let m1_id = m1["id"].as_str().unwrap();
    let m2_id = m2["id"].as_str().unwrap();

    let (_, pub_proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "PUB",
                "name": "Public",
                "description": "",
                "color": "#2563eb",
                "visibility": "company",
                "leadId": env.owner.id,
                "ownerTeamId": null,
                "memberIds": [],
                "targetOn": null
            }),
        )
        .await;
    let (_, priv_proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "PRV",
                "name": "Private",
                "description": "",
                "color": "#000000",
                "visibility": "private",
                "leadId": env.owner.id,
                "ownerTeamId": null,
                "memberIds": [],
                "targetOn": null
            }),
        )
        .await;

    let item_body = |title: &str, pid: &Value| {
        json!({
            "title": title,
            "typeKey": "task",
            "projectId": pid,
            "teamId": null,
            "parentId": null,
            "assigneeId": env.owner.id,
            "priority": "medium",
            "startOn": null,
            "dueOn": null,
            "publishOn": null,
            "productIds": [],
            "featureIds": [],
            "fieldValues": {}
        })
    };
    let (_, item_a) = env
        .post(
            &env.owner,
            "/v1/work-items",
            item_body("A", &pub_proj["id"]),
        )
        .await;
    let (_, item_b) = env
        .post(
            &env.owner,
            "/v1/work-items",
            item_body("B", &pub_proj["id"]),
        )
        .await;
    let (_, hidden) = env
        .post(
            &env.owner,
            "/v1/work-items",
            item_body("Hidden", &priv_proj["id"]),
        )
        .await;
    let a_id = item_a["id"].as_str().unwrap();
    let b_id = item_b["id"].as_str().unwrap();
    let h_id = hidden["id"].as_str().unwrap();

    let link_src = |mid: &str| {
        json!({
            "sourceModule": "chat",
            "resourceType": "channel",
            "resourceId": room_id,
            "partType": "message",
            "partId": mid,
            "revisionId": null
        })
    };
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{a_id}/resource-links"),
            json!({ "expectedVersion": 1, "source": link_src(m1_id) }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{a_id}/resource-links"),
            json!({ "expectedVersion": 2, "source": link_src(m2_id) }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{b_id}/resource-links"),
            json!({ "expectedVersion": 1, "source": link_src(m1_id) }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{h_id}/resource-links"),
            json!({ "expectedVersion": 1, "source": link_src(m2_id) }),
        )
        .await
        .0,
        StatusCode::CREATED
    );

    // Existing whole-resource caller keeps per-item deduplication.
    let (st, legacy) = env
        .get(
            &member,
            &format!("/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId={room_id}"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let mut legacy_ids: Vec<&str> = legacy["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["itemId"].as_str().unwrap())
        .collect();
    legacy_ids.sort_unstable();
    let mut expected_legacy = vec![a_id, b_id];
    expected_legacy.sort_unstable();
    assert_eq!(legacy_ids, expected_legacy);

    // includeParts=true&limit=2 returns all 3 readable (part, item) pairs across 2 pages.
    let (st, p1) = env
        .get(
            &member,
            &format!("/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId={room_id}&includeParts=true&limit=2"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(p1["data"].as_array().unwrap().len(), 2);
    let cursor = p1["nextCursor"].as_str().unwrap();
    let (st, p2) = env
        .get(
            &member,
            &format!("/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId={room_id}&includeParts=true&limit=2&cursor={cursor}"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(p2["data"].as_array().unwrap().len(), 1);
    assert_eq!(p2["nextCursor"], Value::Null);

    let mut pairs: Vec<String> = p1["data"]
        .as_array()
        .unwrap()
        .iter()
        .chain(p2["data"].as_array().unwrap().iter())
        .map(|r| {
            format!(
                "{}:{}:{}",
                r["partType"].as_str().unwrap(),
                r["partId"].as_str().unwrap(),
                r["itemId"].as_str().unwrap()
            )
        })
        .collect();
    pairs.sort();
    let mut expected = vec![
        format!("message:{m1_id}:{a_id}"),
        format!("message:{m2_id}:{a_id}"),
        format!("message:{m1_id}:{b_id}"),
    ];
    expected.sort();
    assert_eq!(pairs, expected);
    env.finish().await;
}

#[tokio::test]
async fn item6_approval_sync_formats_decided_at_rfc3339() {
    let env = Env::new().await;
    let approver = env.invite("approver@acme.test", OrgRole::Member).await;

    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "APR",
                "name": "Approvals",
                "description": "",
                "color": "#2563eb",
                "visibility": "company",
                "leadId": env.owner.id,
                "ownerTeamId": null,
                "memberIds": [],
                "targetOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, item) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Launch gate",
                "typeKey": "task",
                "projectId": proj["id"],
                "teamId": null,
                "parentId": null,
                "assigneeId": env.owner.id,
                "priority": "medium",
                "startOn": null,
                "dueOn": null,
                "publishOn": null,
                "productIds": [],
                "featureIds": [],
                "fieldValues": {}
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let item_id = item["id"].as_str().unwrap();

    let (st, link) = env
        .post(
            &env.owner,
            &format!("/v1/work-items/{item_id}/approval-requests"),
            json!({
                "expectedVersion": 1,
                "approverId": approver.id,
                "title": "Security review",
                "description": "Check scopes",
                "stepName": "Security"
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let req_id = link["requestId"].as_str().unwrap();
    let step_id = link["stepId"].as_str().unwrap();

    let (st, _) = env
        .post(
            &approver,
            &format!("/v1/requests/{req_id}/decisions"),
            json!({
                "stepId": step_id,
                "expectedVersion": 1,
                "decision": "approve",
                "reason": "Looks good"
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let (st, approvals) = env
        .get(
            &env.owner,
            &format!("/v1/work-items/{item_id}/approval-requests"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let decided_at = approvals["data"][0]["decidedAt"].as_str().unwrap();
    assert!(!decided_at.contains("TS_FMT"));
    // Exact RFC 3339 UTC with 3 decimals: YYYY-MM-DDTHH:MM:SS.sssZ
    assert_eq!(decided_at.len(), 24, "unexpected decidedAt: {decided_at}");
    assert!(
        decided_at.ends_with('Z'),
        "decidedAt must be UTC: {decided_at}"
    );
    assert_eq!(&decided_at[4..5], "-");
    assert_eq!(&decided_at[10..11], "T");
    assert_eq!(&decided_at[19..20], ".");
    env.finish().await;
}

#[tokio::test]
async fn item7_replayed_create_initiative_rechecks_access() {
    let env = Env::new().await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;

    let (st, priv_prod) = env
        .post(
            &env.owner,
            "/v1/products",
            json!({
                "name": "Revoked Prod",
                "vision": "",
                "audience": "",
                "visibility": "private",
                "ownerId": env.owner.id,
                "memberIds": [member.id]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let prod_id = priv_prod["id"].as_str().unwrap();

    let key = Uuid::now_v7().to_string();
    let body = json!({
        "title": "Private Initiative",
        "ownerId": env.owner.id,
        "status": "active",
        "productIds": [prod_id]
    });
    let (st, created) = env
        .req(
            &member,
            "POST",
            "/v1/initiatives",
            Some(body.clone()),
            Some(&key),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    assert!(created["id"].as_str().is_some());

    // Owner revokes member from the private product.
    assert_eq!(
        env.patch(
            &env.owner,
            &format!("/v1/products/{prod_id}"),
            json!({ "expectedVersion": 1, "changes": { "memberIds": [] } }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Replaying the same create_initiative request now returns 404 not_found.
    let (st, replay_body) = env
        .req(&member, "POST", "/v1/initiatives", Some(body), Some(&key))
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(error_code(&replay_body), "not_found");
    env.finish().await;
}

#[tokio::test]
async fn item8_superseded_observation_excluded_from_latest_value_and_kr_status() {
    let env = Env::new().await;

    let (st, goal) = env
        .post(
            &env.owner,
            "/v1/goals",
            json!({
                "title": "Conversion",
                "periodLabel": "2026-Q4",
                "startsOn": "2026-10-01",
                "endsOn": "2026-12-31",
                "status": "active",
                "keyResults": [{ "title": "Reach 50%" }]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let goal_id = goal["id"].as_str().unwrap();
    let kr_id = goal["keyResults"][0]["id"].as_str().unwrap();

    let (st, metric) = env
        .post(
            &env.owner,
            "/v1/metrics",
            json!({
                "name": "Signup conversion",
                "unit": "proportion_percent",
                "direction": "higher_is_better",
                "baseline": 10.0,
                "target": 50.0,
                "keyResultId": kr_id
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let metric_id = metric["id"].as_str().unwrap();

    // Mistaken observation on a later date that looks "met".
    let (st, wrong) = env
        .post(
            &env.owner,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 80.0, "observedOn": "2026-12-20" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let wrong_id = wrong["id"].as_str().unwrap();

    // Correction supersedes it with an earlier observedOn and a missed value.
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 20.0, "observedOn": "2026-12-10", "supersedesId": wrong_id }),
        )
        .await
        .0,
        StatusCode::CREATED
    );

    let (st, metric_now) = env
        .get(&env.owner, &format!("/v1/metrics/{metric_id}"))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(metric_now["latestValue"], 20.0);
    assert_eq!(metric_now["latestObservedOn"], "2026-12-10");
    assert_eq!(metric_now["status"], "missed");

    let (st, goal_now) = env.get(&env.owner, &format!("/v1/goals/{goal_id}")).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(goal_now["keyResults"][0]["outcomeStatus"], "missed");
    assert_eq!(goal_now["outcomeStatus"], "missed");
    env.finish().await;
}
