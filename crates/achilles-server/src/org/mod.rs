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
mod work;

use std::sync::Arc;

use achilles_auth::{
    AuthService, ContactPairHook, MembershipHook, NoopContactPairHook, NoopMembershipHook,
};
use achilles_blobs::BlobService;
use achilles_calendar::EventService;
use achilles_collab::manager::RecheckScope;
use achilles_contacts::Caller;
use achilles_contacts::external::ExternalContactService;
use achilles_contacts::teams::TeamService;
use achilles_contacts::user_groups::UserGroupService;
use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_core::meetings::{
    ConferenceProvisioner, LiveMeetingAvailability, MeetingOpenCheck, NoopConferenceProvisioner,
    NoopLiveMeetingAvailability,
};
use achilles_core::request_id::RequestId;
use achilles_core::team_space::TeamSpaceProvisioner;
use achilles_core::team_work::TeamWorkDetach;
use achilles_docs::comments::{
    DocsCommentsService, NoopThreadChangeNotifier, ThreadChangeNotifier,
};
use achilles_perm::PermissionService;
use achilles_realtime::gateway::Gateway;
use achilles_tasks::PgTeamWorkDetach;
use achilles_workspace::assets::{AssetGrant, GrantSubjectType};
use achilles_workspace::{PgTeamSpaceProvisioner, WorkspaceHooks, WorkspaceService};
use axum::Router;
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use uuid::Uuid;

use crate::auth::{AuthState, Session};
use crate::body_limit::MAX_BODY_BYTES;
use crate::crdt::revocation::AskedRechecks;
use crate::office::OfficeImports;

/// Everything the org endpoints need. The services in `achilles-contacts` are built per request
/// from these shared handles.
#[derive(Clone)]
pub struct OrgState {
    pub(crate) auth: AuthState,
    pool: PgPool,
    perm: Arc<dyn PermissionService>,
    gateway: Option<Arc<Gateway>>,
    membership_hook: Arc<dyn MembershipHook>,
    pair_hook: Arc<dyn ContactPairHook>,
    live_meetings: Arc<dyn LiveMeetingAvailability>,
    conference: Arc<dyn ConferenceProvisioner>,
    meeting_open_check: Option<Arc<dyn MeetingOpenCheck<PgConnection>>>,
    /// Whether a media plane exists, so the conference routes can answer 503 before reading a path id.
    conference_available: bool,
    outbox_wake: Option<Arc<Notify>>,
    /// Object storage for room photos and videos; `None` answers those routes with 503.
    blobs: Option<Arc<BlobService>>,
    /// Storage hooks for workspace asset creates and duplicates; no-op defaults until boot binds real ones.
    workspace_hooks: WorkspaceHooks,
    /// Creates a team's default Space inside team transactions; the production provisioner by default.
    team_space_provisioner: Arc<dyn TeamSpaceProvisioner<PgConnection>>,
    /// Checks and detaches Work references inside team delete transactions.
    team_work_detach: Arc<dyn TeamWorkDetach<PgConnection>>,
    /// Counts the detached thumbnail tasks, so shutdown can wait for them.
    thumbnail_tasks: crate::ThumbnailTasks,
    /// Counts the detached blob completion tasks, so shutdown can wait for them.
    complete_tasks: crate::CompleteTasks,
    /// Post-commit live room notifier for document comment thread changes.
    thread_notifier: Arc<dyn ThreadChangeNotifier>,
    /// The Office import service; `None` answers its routes with 503.
    office_imports: Option<Arc<OfficeImports>>,
    /// The revocation tailer's list, once boot binds it.
    asked_rechecks: AskedRechecks,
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
            pair_hook: Arc::new(NoopContactPairHook),
            live_meetings: Arc::new(NoopLiveMeetingAvailability),
            conference: Arc::new(NoopConferenceProvisioner),
            meeting_open_check: None,
            conference_available: false,
            outbox_wake: None,
            blobs: None,
            workspace_hooks: WorkspaceHooks::default(),
            team_space_provisioner: Arc::new(PgTeamSpaceProvisioner::new()),
            team_work_detach: Arc::new(PgTeamWorkDetach::new()),
            thumbnail_tasks: crate::ThumbnailTasks::default(),
            complete_tasks: crate::CompleteTasks::default(),
            thread_notifier: Arc::new(NoopThreadChangeNotifier),
            office_imports: None,
            asked_rechecks: AskedRechecks::default(),
        }
    }

    /// Attaches the blob service the room media routes use. The router passes the same service
    /// it gives `/v1/blobs`.
    #[must_use]
    pub fn with_blobs(mut self, blobs: Option<Arc<BlobService>>) -> Self {
        self.blobs = blobs;
        self
    }

    pub(crate) fn blobs(&self) -> Option<Arc<BlobService>> {
        self.blobs.clone()
    }

    /// Attaches the detached-task count graceful shutdown waits for. Boot passes the same
    /// one it waits on itself; every other construction keeps its own.
    #[must_use]
    pub fn with_thumbnail_tasks(mut self, thumbnail_tasks: crate::ThumbnailTasks) -> Self {
        self.thumbnail_tasks = thumbnail_tasks;
        self
    }

    pub(crate) fn thumbnail_tasks(&self) -> &crate::ThumbnailTasks {
        &self.thumbnail_tasks
    }

    /// Attaches the blob completion count graceful shutdown waits for.
    #[must_use]
    pub fn with_complete_tasks(mut self, complete_tasks: crate::CompleteTasks) -> Self {
        self.complete_tasks = complete_tasks;
        self
    }

    pub(crate) fn complete_tasks(&self) -> &crate::CompleteTasks {
        &self.complete_tasks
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

    /// Attaches a hook notified inside external contact block/remove transactions before commit.
    #[must_use]
    pub fn with_pair_hook(mut self, hook: Arc<dyn ContactPairHook>) -> Self {
        self.pair_hook = hook;
        self
    }

    /// Attaches the live-meeting availability lookup for profile-card availability.
    #[must_use]
    pub fn with_live_meetings(mut self, live: Arc<dyn LiveMeetingAvailability>) -> Self {
        self.live_meetings = live;
        self
    }

    /// Binds the calendar conference provisioner and whether a media plane backs it.
    #[must_use]
    pub fn with_conference(
        mut self,
        conference: Arc<dyn ConferenceProvisioner>,
        available: bool,
    ) -> Self {
        self.conference = conference;
        self.conference_available = available;
        self
    }

    /// Binds the calendar store guard checked after a provision.
    #[must_use]
    pub fn with_meeting_open_check(
        mut self,
        check: Arc<dyn MeetingOpenCheck<PgConnection>>,
    ) -> Self {
        self.meeting_open_check = Some(check);
        self
    }

    /// Attaches the shared outbox dispatcher wake.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    /// Attaches the workspace storage hooks the asset routes judge creates and duplicates with.
    #[must_use]
    pub fn with_workspace_hooks(mut self, hooks: WorkspaceHooks) -> Self {
        self.workspace_hooks = hooks;
        self
    }

    /// Attaches the provisioner that creates a team's default Space inside team transactions.
    #[must_use]
    pub fn with_team_space_provisioner(
        mut self,
        provisioner: Arc<dyn TeamSpaceProvisioner<PgConnection>>,
    ) -> Self {
        self.team_space_provisioner = provisioner;
        self
    }

    /// Attaches the Work detach hook called inside team delete transactions.
    #[must_use]
    pub fn with_team_work_detach(
        mut self,
        work_detach: Arc<dyn TeamWorkDetach<PgConnection>>,
    ) -> Self {
        self.team_work_detach = work_detach;
        self
    }

    /// Attaches the post-commit live room notifier for document comment changes.
    #[must_use]
    pub fn with_thread_notifier(mut self, notifier: Arc<dyn ThreadChangeNotifier>) -> Self {
        self.thread_notifier = notifier;
        self
    }

    /// Attaches the Office import service the import routes use.
    #[must_use]
    pub fn with_office_imports(mut self, imports: Option<Arc<OfficeImports>>) -> Self {
        self.office_imports = imports;
        self
    }

    pub(crate) fn office_imports(&self) -> Option<Arc<OfficeImports>> {
        self.office_imports.clone()
    }

    /// Attaches the list the revocation tailer takes asked rechecks from.
    #[must_use]
    pub(crate) fn with_asked_rechecks(mut self, asked: AskedRechecks) -> Self {
        self.asked_rechecks = asked;
        self
    }

    /// The shared outbox wake, for services built outside this module.
    pub(crate) fn outbox_wake(&self) -> Option<Arc<Notify>> {
        self.outbox_wake.clone()
    }

    pub(crate) fn workspace_hooks(&self) -> &WorkspaceHooks {
        &self.workspace_hooks
    }

    /// The calendar event service with this state's conference provisioner and outbox wake.
    pub(crate) fn event_service(&self) -> EventService {
        let service =
            EventService::new(self.pool.clone()).with_conference(Arc::clone(&self.conference));
        let service = match &self.meeting_open_check {
            Some(check) => service.with_meeting_open_check(Arc::clone(check)),
            None => service,
        };
        match &self.outbox_wake {
            Some(wake) => service.with_outbox_wake(Arc::clone(wake)),
            None => service,
        }
    }

    /// The team service with this state's outbox wake, team Space provisioner, and Work detach hook.
    pub(crate) fn team_service(&self) -> TeamService {
        let service = TeamService::new(self.pool.clone(), Arc::clone(&self.perm))
            .with_space_provisioner(Arc::clone(&self.team_space_provisioner))
            .with_work_detach(Arc::clone(&self.team_work_detach));
        match &self.outbox_wake {
            Some(wake) => service.with_outbox_wake(Arc::clone(wake)),
            None => service,
        }
    }

    /// The workspace service with this state's hooks, outbox wake and document recheck.
    pub(crate) fn workspace_service(&self) -> WorkspaceService {
        let asked = self.asked_rechecks.clone();
        // A hint in this process: the request answers the same without it.
        let service = WorkspaceService::new(
            self.pool.clone(),
            Arc::clone(&self.perm),
            self.workspace_hooks.clone(),
        )
        .with_changed_grant_listener(Arc::new(move |asset_id, grant| {
            asked.ask(recheck_scope(asset_id, grant));
        }));
        match &self.outbox_wake {
            Some(wake) => service.with_outbox_wake(Arc::clone(wake)),
            None => service,
        }
    }

    /// The comments service of one kind of asset, sharing this state's pool, permissions,
    /// workspace, and wake.
    pub(crate) fn comments_service(&self, kind: AssetKind) -> DocsCommentsService {
        let service = DocsCommentsService::new(
            self.pool.clone(),
            Arc::clone(&self.perm),
            self.workspace_service(),
            kind,
        )
        .with_thread_notifier(Arc::clone(&self.thread_notifier));
        match &self.outbox_wake {
            Some(wake) => service.with_outbox_wake(Arc::clone(wake)),
            None => service,
        }
    }

    /// The user group service with this state's outbox wake.
    pub(crate) fn user_group_service(&self) -> UserGroupService {
        let service = UserGroupService::new(self.pool.clone());
        match &self.outbox_wake {
            Some(wake) => service.with_outbox_wake(Arc::clone(wake)),
            None => service,
        }
    }

    /// The external contact service with this state's contact pair hook.
    pub(crate) fn external_contact_service(&self) -> ExternalContactService {
        ExternalContactService::new(self.pool.clone()).with_pair_hook(Arc::clone(&self.pair_hook))
    }

    #[must_use]
    pub fn conference_available(&self) -> bool {
        self.conference_available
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
        .merge(work::router())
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
    doc.merge(work::openapi());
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

/// The open document sockets a grant covers.
fn recheck_scope(asset_id: Uuid, grant: &AssetGrant) -> RecheckScope {
    let subject = &grant.subject;
    match subject.subject_type {
        GrantSubjectType::User | GrantSubjectType::Guest => RecheckScope::AssetUser {
            asset_id,
            user_id: subject.id,
        },
        GrantSubjectType::Group | GrantSubjectType::Conversation => {
            RecheckScope::Asset { asset_id }
        }
    }
}

#[cfg(test)]
mod tests {
    use achilles_workspace::assets::{AssetRole, GrantSubjectView};

    use super::*;

    #[test]
    fn a_person_is_rechecked_alone_and_a_group_or_chat_with_the_whole_document() {
        let asset_id = Uuid::from_u128(1);
        let user_id = Uuid::from_u128(2);
        let scope = |subject_type| {
            recheck_scope(
                asset_id,
                &AssetGrant {
                    id: Uuid::from_u128(3),
                    subject: GrantSubjectView {
                        subject_type,
                        id: user_id,
                        display_name: None,
                        email: None,
                    },
                    role: AssetRole::Editor,
                    granted_by: None,
                    created_at: String::new(),
                },
            )
        };
        for one in [GrantSubjectType::User, GrantSubjectType::Guest] {
            assert_eq!(scope(one), RecheckScope::AssetUser { asset_id, user_id });
        }
        for many in [GrantSubjectType::Group, GrantSubjectType::Conversation] {
            assert_eq!(scope(many), RecheckScope::Asset { asset_id });
        }
    }
}
