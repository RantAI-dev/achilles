#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Shared PostgreSQL fixture for Work daily essentials tests.

#[path = "../../../achilles-perm/tests/support/pg.rs"]
pub mod pg;

use std::sync::{Arc, Mutex};

use achilles_auth::OrgRole;
use achilles_contacts::Caller;
use achilles_notify::{
    Caller as NotifyCaller, ListParams, Notification, NotificationEvent, NotificationPublisher,
    NotificationRegistry, NotificationService, NotificationSource, poll_once,
};
use achilles_server::notifications::work_source_for_test;
use achilles_tasks::items::mutations::create_item;
use achilles_tasks::items::query::list_items;
use achilles_tasks::items::types::{
    NewWorkItem, SortField, WorkItemDetail, WorkItemSort, WorkItemsFilter,
};
use pg::TestDb;
use serde_json::Map;
use sqlx::PgPool;
use uuid::Uuid;

#[derive(Default, Clone)]
pub struct RecordingPublisher {
    pub events: Arc<Mutex<Vec<(Uuid, Uuid, NotificationEvent)>>>,
}

impl NotificationPublisher for RecordingPublisher {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: NotificationEvent) {
        self.events.lock().unwrap().push((org_id, user_id, event));
    }
}

pub struct Fixture {
    pub db: TestDb,
    pub org_id: Uuid,
    pub registry: Arc<NotificationRegistry>,
    pub publisher: RecordingPublisher,
    pub notify: NotificationService,
}

impl Fixture {
    pub async fn new() -> Self {
        let db = TestDb::new().await;
        let org_id = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Work Essentials Org')")
            .bind(org_id)
            .execute(&db.pool)
            .await
            .unwrap();
        let source: Arc<dyn NotificationSource> = work_source_for_test(db.pool.clone());
        let registry = Arc::new(NotificationRegistry::new().register(source).unwrap());
        let publisher = RecordingPublisher::default();
        let notify = NotificationService::new(
            db.pool.clone(),
            Arc::clone(&registry),
            Arc::new(publisher.clone()),
        );
        Self {
            db,
            org_id,
            registry,
            publisher,
            notify,
        }
    }

    pub fn pool(&self) -> &PgPool {
        &self.db.pool
    }

    pub async fn finish(self) {
        self.db.finish().await;
    }

    pub async fn add_user(&self, name: &str, role: OrgRole) -> Caller {
        let user_id = Uuid::now_v7();
        let role_str = match role {
            OrgRole::Owner => "owner",
            OrgRole::Admin => "admin",
            OrgRole::Member => "member",
            OrgRole::Guest => "guest",
        };
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status)
             VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
        )
        .bind(user_id)
        .bind(name)
        .execute(self.pool())
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(self.org_id)
            .bind(user_id)
            .bind(role_str)
            .execute(self.pool())
            .await
            .unwrap();
        Caller {
            user_id,
            org_id: self.org_id,
            role,
            request_id: None,
        }
    }

    pub async fn create_project(&self, lead: &Caller, key: &str, visibility: &str) -> Uuid {
        let project_id = Uuid::now_v7();
        let mut tx = self.pool().begin().await.unwrap();
        sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
            .bind(self.org_id.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO task_projects (id, org_id, key, name, lead_id, visibility, state)
             VALUES ($1, $2, $3, $4, $5, $6, 'active')",
        )
        .bind(project_id)
        .bind(self.org_id)
        .bind(key)
        .bind(format!("Project {key}"))
        .bind(lead.user_id)
        .bind(visibility)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        project_id
    }

    pub async fn add_project_member(&self, project_id: Uuid, user_id: Uuid) {
        let mut tx = self.pool().begin().await.unwrap();
        sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
            .bind(self.org_id.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO task_project_members (id, org_id, project_id, user_id)
             VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(self.org_id)
        .bind(project_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn new_item(
        &self,
        caller: &Caller,
        title: &str,
        project_id: Option<Uuid>,
        assignee_id: Option<Uuid>,
    ) -> WorkItemDetail {
        create_item(
            self.pool(),
            caller,
            &Uuid::now_v7().to_string(),
            NewWorkItem {
                title: title.to_owned(),
                type_key: "task".to_owned(),
                project_id: project_id.map(|id| id.to_string()),
                team_id: None,
                parent_id: None,
                assignee_id: assignee_id.map(|id| id.to_string()),
                priority: "medium".to_owned(),
                start_on: None,
                due_on: None,
                publish_on: None,
                product_ids: Vec::new(),
                feature_ids: Vec::new(),
                field_values: Map::new(),
                description: String::new(),
                acceptance: String::new(),
                labels: Vec::new(),
                checklist: Vec::new(),
                image_blob_ids: Vec::new(),
            },
        )
        .await
        .unwrap()
    }

    pub async fn seed_ready_png(&self, uploader: Uuid, size_bytes: i64) -> Uuid {
        let blob_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO blobs (
                id, org_id, uploaded_by, filename, content_type, detected_type,
                size, sha256, status, storage_key, uploaded_at, expires_at
             ) VALUES (
                $1, $2, $3, 'shot.png', 'image/png', 'image/png',
                $4, decode(repeat('aa', 32), 'hex'), 'ready', $5, now(), now() + interval '1 day'
             )",
        )
        .bind(blob_id)
        .bind(self.org_id)
        .bind(uploader)
        .bind(size_bytes)
        .bind(format!("orgs/{}/blobs/{blob_id}", self.org_id))
        .execute(self.pool())
        .await
        .unwrap();
        blob_id
    }

    pub async fn set_rank(&self, item_id: Uuid, rank: &str) {
        let mut tx = self.pool().begin().await.unwrap();
        sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
            .bind(self.org_id.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("UPDATE tasks SET rank = $3::text::numeric WHERE org_id = $1 AND id = $2")
            .bind(self.org_id)
            .bind(item_id)
            .bind(rank)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    pub async fn rank_of(&self, item_id: Uuid) -> String {
        let mut tx = self.pool().begin().await.unwrap();
        sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
            .bind(self.org_id.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query_scalar("SELECT rank::text FROM tasks WHERE org_id = $1 AND id = $2")
            .bind(self.org_id)
            .bind(item_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap()
    }

    pub async fn list_all_by_rank(
        &self,
        caller: &Caller,
        project_id: Uuid,
        descending: bool,
        limit: i64,
    ) -> Vec<String> {
        let mut out = Vec::new();
        let mut cursor = None;
        loop {
            let page = list_items(
                self.pool(),
                caller,
                WorkItemsFilter {
                    project_ids: vec![project_id],
                    sort: WorkItemSort {
                        field: SortField::Rank,
                        descending,
                    },
                    limit,
                    cursor,
                    ..WorkItemsFilter::default()
                },
                |_| async { true },
            )
            .await
            .unwrap();
            for row in page.data {
                out.push(row.title);
            }
            match page.next_cursor {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }
        out
    }

    pub async fn drain(&self) {
        loop {
            let scanned = poll_once(self.pool(), &self.registry, &self.publisher)
                .await
                .unwrap();
            if scanned == 0 {
                return;
            }
        }
    }

    pub async fn inbox(&self, caller: &Caller) -> Vec<Notification> {
        self.notify
            .list(
                &NotifyCaller {
                    org_id: caller.org_id,
                    user_id: caller.user_id,
                    is_guest: caller.is_guest(),
                },
                &ListParams {
                    unread_only: None,
                    limit: Some("100".to_owned()),
                    cursor: None,
                },
            )
            .await
            .unwrap()
            .data
    }
}
