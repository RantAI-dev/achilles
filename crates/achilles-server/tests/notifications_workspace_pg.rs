#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL tests for `WorkspaceNotificationSource` (`--features pg-tests`, W4-2b PR B, plan
//! Behaviour 13 and 14). A grant writes one `workspace.asset_shared` row, and the consumer turns
//! it into `workspace_share` notifications: one per user or guest recipient, one per active
//! non-guest group member except the sharer. `visible()` follows the grant and the trash.
//! Each test drives the real services and checks the rows the consumer stored.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::{Arc, Mutex};

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_contacts::Caller as ContactsCaller;
use achilles_contacts::user_groups::{CreateUserGroup, UserGroupService};
use achilles_core::asset_kind::AssetKind;
use achilles_notify::{
    Caller, ListParams, Notification, NotificationEvent, NotificationPublisher,
    NotificationRegistry, NotificationService, NotificationSource, TargetRef, Viewer, poll_once,
};
use achilles_perm::{
    BoxFuture, ObjectRef, ObjectType, OrgId, PermError, PermissionService, PgPermissionService,
    PgTupleWriter, Relation, Subject,
};
use achilles_server::notifications::workspace_source_for_test;
use achilles_workspace::assets::{AssetRole, CreateAssetInput, CreateGrant, GrantTarget};
use achilles_workspace::{WorkspaceCaller, WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::PgPool;
use uuid::Uuid;

#[derive(Default, Clone)]
struct RecordingPublisher {
    events: Arc<Mutex<Vec<(Uuid, Uuid, NotificationEvent)>>>,
}

impl NotificationPublisher for RecordingPublisher {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: NotificationEvent) {
        self.events.lock().unwrap().push((org_id, user_id, event));
    }
}

/// A person of the fixture's org, with their role.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Person {
    id: Uuid,
    role: OrgRole,
}

/// One org on a fresh database, with the workspace service and the registry that runs the
/// workspace source.
struct Fixture {
    db: TestDb,
    org: Uuid,
    ws: WorkspaceService,
    source: Arc<dyn NotificationSource>,
    registry: Arc<NotificationRegistry>,
    publisher: RecordingPublisher,
    notify: NotificationService,
}

impl Fixture {
    async fn new() -> Self {
        let db = TestDb::new().await;
        let org = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Workspace Notify Org')")
            .bind(org)
            .execute(&db.pool)
            .await
            .unwrap();
        let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(db.pool.clone()));
        let ws = WorkspaceService::new(
            db.pool.clone(),
            Arc::clone(&perm),
            WorkspaceHooks::default(),
        );
        let source = workspace_source_for_test(Arc::clone(&perm), db.pool.clone());
        let registry = Arc::new(
            NotificationRegistry::new()
                .register(Arc::clone(&source))
                .unwrap(),
        );
        let publisher = RecordingPublisher::default();
        let notify = NotificationService::new(
            db.pool.clone(),
            Arc::clone(&registry),
            Arc::new(publisher.clone()),
        );
        Self {
            db,
            org,
            ws,
            source,
            registry,
            publisher,
            notify,
        }
    }

    /// Drops the test database, as the other PostgreSQL tests do at their end.
    async fn finish(self) {
        self.db.finish().await;
    }

    fn pool(&self) -> &PgPool {
        &self.db.pool
    }

    /// An active person with `role` and the primary email `<name>@notify.test`, with the org
    /// tuples of the role.
    async fn person(&self, role: OrgRole, name: &str) -> (Person, String) {
        let id = Uuid::now_v7();
        let email = format!("{name}@notify.test");
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
        )
        .bind(id)
        .bind(name)
        .execute(self.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
             VALUES ($1, $2, $3, $4, true)",
        )
        .bind(Uuid::now_v7())
        .bind(id)
        .bind(&email)
        .bind(achilles_auth::email::normalize(&email))
        .execute(self.pool())
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(self.org)
            .bind(id)
            .bind(role_text(role))
            .execute(self.pool())
            .await
            .unwrap();
        self.write_org_tuples(id, role).await;
        (Person { id, role }, email)
    }

    async fn write_org_tuples(&self, user: Uuid, role: OrgRole) {
        let tuples = org_role_tuples(self.org, user, role).unwrap();
        if tuples.is_empty() {
            return;
        }
        let ctx = AuditContext {
            actor: Actor::system(),
            request_id: None,
        };
        let mut tx = self.pool().begin().await.unwrap();
        PgTupleWriter::write(&mut tx, OrgId::new(self.org).unwrap(), &ctx, &tuples)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    fn caller(&self, person: Person) -> WorkspaceCaller {
        WorkspaceCaller {
            user_id: person.id,
            org_id: self.org,
            role: person.role,
            request_id: None,
        }
    }

    async fn doc(&self, owner: Person, title: &str) -> Uuid {
        self.ws
            .create_asset(
                &self.caller(owner),
                CreateAssetInput {
                    kind: AssetKind::Doc,
                    title: title.to_owned(),
                    space_id: None,
                },
            )
            .await
            .unwrap()
            .id
    }

    /// A grant `sharer` makes with notifications on; returns the grant's id.
    async fn share(
        &self,
        sharer: Person,
        asset: Uuid,
        target: GrantTarget,
        role: AssetRole,
    ) -> Uuid {
        self.ws
            .create_grant(
                &self.caller(sharer),
                asset,
                CreateGrant {
                    target,
                    role,
                    notify: true,
                },
            )
            .await
            .unwrap()
            .grant
            .id
    }

    /// A user group of the org owned by `owner`, with `members` on its roster.
    async fn group(&self, owner: Person, members: &[Person]) -> Uuid {
        let caller = ContactsCaller {
            user_id: owner.id,
            org_id: self.org,
            role: owner.role,
            request_id: None,
        };
        UserGroupService::new(self.pool().clone())
            .create(
                &caller,
                CreateUserGroup {
                    handle: format!("g-{}", Uuid::now_v7().simple()),
                    name: "Launch crew".to_owned(),
                    description: String::new(),
                    member_ids: members.iter().map(|m| m.id.to_string()).collect(),
                },
            )
            .await
            .unwrap()
            .id
    }

    /// Runs the consumer until the outbox holds no row it has not read, as the production loop
    /// does. Nothing else writes in these tests, so no row is held back.
    async fn drain(&self) {
        loop {
            let scanned = poll_once(self.pool(), &self.registry, &self.publisher)
                .await
                .unwrap();
            if scanned == 0 {
                return;
            }
        }
    }

    /// The notifications `person` can list, newest first.
    async fn inbox(&self, person: Person) -> Vec<Notification> {
        self.notify
            .list(
                &Caller {
                    org_id: self.org,
                    user_id: person.id,
                    is_guest: person.role == OrgRole::Guest,
                },
                &ListParams::default(),
            )
            .await
            .unwrap()
            .data
    }

    /// Whether the workspace source says `asset` is visible to `person`.
    async fn visible(&self, person: Person, asset: Uuid) -> bool {
        let viewer = Viewer {
            org_id: self.org,
            user_id: person.id,
            is_guest: person.role == OrgRole::Guest,
        };
        let target = TargetRef {
            target_type: "asset".to_owned(),
            id: asset,
            parent_id: None,
        };
        self.source
            .visible(&viewer, std::slice::from_ref(&target))
            .await
            .unwrap()[0]
    }
}

fn role_text(role: OrgRole) -> &'static str {
    match role {
        OrgRole::Owner => "owner",
        OrgRole::Admin => "admin",
        OrgRole::Member => "member",
        OrgRole::Guest => "guest",
    }
}

/// Trashes `asset` in SQL, as the trash flow will.
async fn trash(pool: &PgPool, asset: Uuid) {
    sqlx::query(
        "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' WHERE id = $1",
    )
    .bind(asset)
    .execute(pool)
    .await
    .unwrap();
}

/// A permission service whose every answer is a store error, as an outage would give.
struct StoreDown;

impl PermissionService for StoreDown {
    fn check<'a>(
        &'a self,
        _org: OrgId,
        _subject: &'a Subject,
        _relation: &'a Relation,
        _object: &'a ObjectRef,
    ) -> BoxFuture<'a, Result<bool, PermError>> {
        Box::pin(async {
            Err(PermError::Storage {
                cause: "store is down".to_owned(),
                retry: achilles_core::error::RetryClass::Refused,
            })
        })
    }

    fn list_objects<'a>(
        &'a self,
        _org: OrgId,
        _subject: &'a Subject,
        _relation: &'a Relation,
        _object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        Box::pin(async {
            Err(PermError::Storage {
                cause: "store is down".to_owned(),
                retry: achilles_core::error::RetryClass::Refused,
            })
        })
    }
}

// Behaviour 13: a grant notifies its recipients.

#[tokio::test]
async fn a_user_grant_notifies_the_user_with_the_asset_as_target_and_its_title_as_preview() {
    let fx = Fixture::new().await;
    let (owner, _) = fx.person(OrgRole::Owner, "owner").await;
    let (mira, mira_email) = fx.person(OrgRole::Member, "mira").await;
    let (noor, _) = fx.person(OrgRole::Member, "noor").await;
    let asset = fx.doc(owner, "Q3 plan").await;

    fx.share(
        owner,
        asset,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await;
    fx.drain().await;

    let inbox = fx.inbox(mira).await;
    assert_eq!(inbox.len(), 1, "one notification for the recipient");
    let n = &inbox[0];
    assert_eq!(n.kind, "workspace_share");
    assert_eq!(n.source, "workspace");
    assert_eq!(n.actor_id, Some(owner.id.to_string()));
    let target = n.target.as_ref().unwrap();
    assert_eq!(target.target_type, "asset");
    assert_eq!(target.id, asset.to_string());
    assert_eq!(target.parent_id, None);
    assert_eq!(n.preview.as_deref(), Some("Q3 plan"));

    assert!(
        fx.inbox(owner).await.is_empty(),
        "the sharer gets no notification"
    );
    assert!(
        fx.inbox(noor).await.is_empty(),
        "a member who got no grant gets none"
    );
    fx.finish().await;
}

#[tokio::test]
async fn a_guest_grant_notifies_the_guest() {
    let fx = Fixture::new().await;
    let (owner, _) = fx.person(OrgRole::Owner, "owner").await;
    let (gus, gus_email) = fx.person(OrgRole::Guest, "gus").await;
    let asset = fx.doc(owner, "Q3 plan").await;

    fx.share(
        owner,
        asset,
        GrantTarget::Email(gus_email),
        AssetRole::Commenter,
    )
    .await;
    fx.drain().await;

    let inbox = fx.inbox(gus).await;
    assert_eq!(inbox.len(), 1, "one notification for the guest");
    assert_eq!(inbox[0].kind, "workspace_share");
    assert_eq!(inbox[0].target.as_ref().unwrap().id, asset.to_string());
    assert_eq!(inbox[0].preview.as_deref(), Some("Q3 plan"));
    fx.finish().await;
}

#[tokio::test]
async fn the_preview_is_the_asset_title_cut_to_140_characters() {
    let fx = Fixture::new().await;
    let (owner, _) = fx.person(OrgRole::Owner, "owner").await;
    let (mira, mira_email) = fx.person(OrgRole::Member, "mira").await;
    let title = "a".repeat(200);
    let asset = fx.doc(owner, &title).await;

    fx.share(
        owner,
        asset,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await;
    fx.drain().await;

    let inbox = fx.inbox(mira).await;
    assert_eq!(inbox.len(), 1);
    assert_eq!(inbox[0].preview.as_deref(), Some("a".repeat(140).as_str()));
    fx.finish().await;
}

#[tokio::test]
async fn a_group_grant_notifies_each_active_member_except_the_sharer() {
    let fx = Fixture::new().await;
    let (owner, _) = fx.person(OrgRole::Owner, "owner").await;
    let (mira, _) = fx.person(OrgRole::Member, "mira").await;
    let (noor, _) = fx.person(OrgRole::Member, "noor").await;
    let (dee, _) = fx.person(OrgRole::Member, "dee").await;
    let (outsider, _) = fx.person(OrgRole::Member, "outsider").await;
    let crew = fx.group(owner, &[owner, mira, noor, dee]).await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(fx.org)
        .bind(dee.id)
        .execute(fx.pool())
        .await
        .unwrap();
    let asset = fx.doc(owner, "Launch plan").await;

    fx.share(owner, asset, GrantTarget::Group(crew), AssetRole::Editor)
        .await;
    fx.drain().await;

    for member in [mira, noor] {
        let inbox = fx.inbox(member).await;
        assert_eq!(inbox.len(), 1, "each active member gets one notification");
        assert_eq!(inbox[0].kind, "workspace_share");
        assert_eq!(inbox[0].target.as_ref().unwrap().id, asset.to_string());
        assert_eq!(inbox[0].preview.as_deref(), Some("Launch plan"));
    }
    assert!(
        fx.inbox(owner).await.is_empty(),
        "the sharer is not notified"
    );
    assert!(
        fx.inbox(dee).await.is_empty(),
        "a deactivated member is not notified"
    );
    assert!(
        fx.inbox(outsider).await.is_empty(),
        "a non-member is not notified"
    );
    fx.finish().await;
}

#[tokio::test]
async fn a_guest_on_the_group_roster_gets_no_notification_from_a_group_grant() {
    let fx = Fixture::new().await;
    let (owner, _) = fx.person(OrgRole::Owner, "owner").await;
    let (mira, _) = fx.person(OrgRole::Member, "mira").await;
    let (noor, _) = fx.person(OrgRole::Member, "noor").await;
    let (gus, gus_email) = fx.person(OrgRole::Guest, "gus").await;
    let crew = fx.group(owner, &[owner, mira, noor]).await;
    // UserGroupService refuses a guest as a member, so the roster row is written directly. The
    // source reads the roster and no tuple, so no group tuple is needed for this test.
    sqlx::query(
        "INSERT INTO user_group_members (id, org_id, group_id, user_id) VALUES ($1, $2, $3, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(fx.org)
    .bind(crew)
    .bind(gus.id)
    .execute(fx.pool())
    .await
    .unwrap();
    let asset = fx.doc(owner, "Launch plan").await;
    // A direct grant lets the guest view the asset, so visible() passes for them and only the
    // roster filter keeps the group's notification away. The direct grant writes no row.
    fx.ws
        .create_grant(
            &fx.caller(owner),
            asset,
            CreateGrant {
                target: GrantTarget::Email(gus_email),
                role: AssetRole::Viewer,
                notify: false,
            },
        )
        .await
        .unwrap();

    fx.share(owner, asset, GrantTarget::Group(crew), AssetRole::Editor)
        .await;
    fx.drain().await;

    for member in [mira, noor] {
        assert_eq!(
            fx.inbox(member).await.len(),
            1,
            "each active non-guest member gets one notification"
        );
    }
    assert!(
        fx.inbox(gus).await.is_empty(),
        "a guest on the roster gets no notification, though the guest can view the asset"
    );
    fx.finish().await;
}

// Behaviour 14: visible() follows the grant and the trash.

#[tokio::test]
async fn visible_is_true_for_a_grantee_and_false_once_the_grant_is_removed() {
    let fx = Fixture::new().await;
    let (owner, _) = fx.person(OrgRole::Owner, "owner").await;
    let (mira, mira_email) = fx.person(OrgRole::Member, "mira").await;
    let (gus, gus_email) = fx.person(OrgRole::Guest, "gus").await;
    let asset = fx.doc(owner, "Q3 plan").await;
    let mira_grant = fx
        .share(
            owner,
            asset,
            GrantTarget::Email(mira_email),
            AssetRole::Viewer,
        )
        .await;
    fx.share(
        owner,
        asset,
        GrantTarget::Email(gus_email),
        AssetRole::Viewer,
    )
    .await;

    assert!(
        fx.visible(mira, asset).await,
        "a member grantee sees the asset"
    );
    assert!(
        fx.visible(gus, asset).await,
        "a guest grantee sees the asset"
    );

    fx.ws
        .delete_grant(&fx.caller(owner), asset, mira_grant)
        .await
        .unwrap();

    assert!(
        !fx.visible(mira, asset).await,
        "the removed grant hides the asset"
    );
    assert!(fx.visible(gus, asset).await, "the other grant is unchanged");
    fx.finish().await;
}

#[tokio::test]
async fn visible_is_false_once_the_asset_is_trashed() {
    let fx = Fixture::new().await;
    let (owner, _) = fx.person(OrgRole::Owner, "owner").await;
    let (mira, mira_email) = fx.person(OrgRole::Member, "mira").await;
    let asset = fx.doc(owner, "Q3 plan").await;
    fx.share(
        owner,
        asset,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await;
    assert!(fx.visible(mira, asset).await);

    trash(fx.pool(), asset).await;

    assert!(
        !fx.visible(mira, asset).await,
        "a trashed asset is not visible"
    );
    assert!(
        !fx.visible(owner, asset).await,
        "the trash hides the asset from its owner too"
    );
    fx.finish().await;
}

#[tokio::test]
async fn visible_is_an_error_when_perm_cannot_answer_and_never_true() {
    let fx = Fixture::new().await;
    let (owner, _) = fx.person(OrgRole::Owner, "owner").await;
    let (mira, mira_email) = fx.person(OrgRole::Member, "mira").await;
    let asset = fx.doc(owner, "Q3 plan").await;
    fx.share(
        owner,
        asset,
        GrantTarget::Email(mira_email),
        AssetRole::Viewer,
    )
    .await;
    // The live-asset row check passes, so the answer depends on perm alone.
    assert!(
        fx.visible(mira, asset).await,
        "the grantee sees the asset while perm answers"
    );

    let source = workspace_source_for_test(Arc::new(StoreDown), fx.pool().clone());
    let viewer = Viewer {
        org_id: fx.org,
        user_id: mira.id,
        is_guest: false,
    };
    let target = TargetRef {
        target_type: "asset".to_owned(),
        id: asset,
        parent_id: None,
    };
    let answer = source.visible(&viewer, std::slice::from_ref(&target)).await;
    assert!(
        answer.is_err(),
        "a perm error is an error, never a visible asset"
    );
    fx.finish().await;
}
