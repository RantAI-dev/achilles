//! The W1-4 endpoints: `/v1/admin/*`, `/v1/teams*`, `/v1/contacts/directory*` and
//! `/v1/contacts/external*`; W2-7 adds `/v1/departments*`, `/v1/user-groups*` and
//! `/v1/admin/users/{userId}/profile`.
//!
//! HTTP wiring only: every rule lives in `achilles-contacts`, and handlers map `ContactsError`
//! through `ApiError::from`. Each area keeps its routes and its OpenAPI paths in its own file.

mod admin;
mod departments;
mod directory;
mod external;
pub(crate) mod profile;
mod teams;
mod user_groups;

use std::sync::Arc;

use achilles_auth::{AuthService, MembershipHook, NoopMembershipHook};
use achilles_contacts::Caller;
use achilles_core::error::ApiError;
use achilles_core::meetings::{LiveMeetingAvailability, NoopLiveMeetingAvailability};
use achilles_core::request_id::RequestId;
use achilles_perm::PermissionService;
use achilles_realtime::gateway::Gateway;
use axum::Router;
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use sqlx::PgPool;

use crate::auth::{AuthState, Session};

/// Everything the org endpoints need. The services in `achilles-contacts` are built per request
/// from these shared handles.
#[derive(Clone)]
pub struct OrgState {
    pub(crate) auth: AuthState,
    pool: PgPool,
    perm: Arc<dyn PermissionService>,
    gateway: Option<Arc<Gateway>>,
    membership_hook: Arc<dyn MembershipHook>,
    live_meetings: Arc<dyn LiveMeetingAvailability>,
}

impl OrgState {
    #[must_use]
    pub fn new(auth: AuthState, pool: PgPool, perm: Arc<dyn PermissionService>) -> Self {
        Self {
            auth,
            pool,
            perm,
            gateway: None,
            membership_hook: Arc::new(NoopMembershipHook),
            live_meetings: Arc::new(NoopLiveMeetingAvailability),
        }
    }

    /// Attaches the realtime gateway so deactivation disconnects the user's sockets in this org.
    #[must_use]
    pub fn with_gateway(mut self, gateway: Arc<Gateway>) -> Self {
        self.gateway = Some(gateway);
        self
    }

    /// Attaches a hook notified inside deactivation/reactivation transactions before commit.
    #[must_use]
    pub fn with_membership_hook(mut self, hook: Arc<dyn MembershipHook>) -> Self {
        self.membership_hook = hook;
        self
    }

    /// Attaches the live-meeting availability lookup for profile-card availability.
    #[must_use]
    pub fn with_live_meetings(mut self, live: Arc<dyn LiveMeetingAvailability>) -> Self {
        self.live_meetings = live;
        self
    }

    #[must_use]
    pub fn auth_service(&self) -> &Arc<AuthService> {
        &self.auth.service
    }

    #[must_use]
    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    #[must_use]
    pub fn perm(&self) -> &Arc<dyn PermissionService> {
        &self.perm
    }

    pub(crate) fn gateway(&self) -> Option<&Arc<Gateway>> {
        self.gateway.as_ref().or(self.auth.gateway.as_ref())
    }

    pub(crate) fn membership_hook(&self) -> &Arc<dyn MembershipHook> {
        &self.membership_hook
    }

    pub(crate) fn live_meetings(&self) -> &Arc<dyn LiveMeetingAvailability> {
        &self.live_meetings
    }
}

/// The same body limit as `/v1/auth/*`: these endpoints carry small JSON documents.
const MAX_BODY_BYTES: usize = 16 * 1024;

/// All org routes, still carrying `OrgState`; `router.rs` supplies the state and the layers.
pub(crate) fn router() -> Router<OrgState> {
    Router::new()
        .merge(admin::router())
        .merge(directory::router())
        .merge(teams::router())
        .merge(external::router())
        .merge(departments::router())
        .merge(profile::router())
        .merge(user_groups::router())
        .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY_BYTES))
}

/// The OpenAPI paths and schemas of every org area, merged into the server's document.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    use utoipa::OpenApi as _;
    let mut doc = admin::AdminDoc::openapi();
    doc.merge(directory::DirectoryDoc::openapi());
    doc.merge(teams::TeamsDoc::openapi());
    doc.merge(external::ExternalDoc::openapi());
    doc.merge(departments::DepartmentsDoc::openapi());
    doc.merge(profile::ProfileDoc::openapi());
    doc.merge(user_groups::UserGroupsDoc::openapi());
    doc
}

/// The authenticated caller of an org endpoint: the session (401 exactly as `/v1/auth/me` without
/// one) plus the request id for audit rows.
pub struct OrgCaller(pub Caller);

impl FromRequestParts<OrgState> for OrgCaller {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &OrgState,
    ) -> Result<Self, Self::Rejection> {
        let session = Session::from_request_parts(parts, &state.auth).await?;
        let request_id = parts.extensions.get::<RequestId>().cloned();
        Ok(Self(Caller::from_session(&session.ctx, request_id)))
    }
}
