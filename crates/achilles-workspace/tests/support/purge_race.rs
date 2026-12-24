//! What the targets that race a permanent purge share: an in-memory object store, a pool wide
//! enough for several open transactions, the organization seed and the wait on PostgreSQL.
//! The including file declares `mod pg`.

use std::collections::HashMap;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_blobs::{ObjectStore, StoreError, VerifiedObject};
use achilles_perm::{OrgId, PgTupleWriter};
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use uuid::Uuid;

use crate::pg::TestDb;

type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// An in-memory `ObjectStore` holding the objects these tests reclaim.
#[derive(Clone, Default)]
pub struct MemStore {
    objects: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}

impl MemStore {
    pub fn put(&self, key: &str, bytes: &[u8]) {
        self.objects
            .lock()
            .unwrap()
            .insert(key.to_owned(), bytes.to_vec());
    }

    pub fn has(&self, key: &str) -> bool {
        self.objects.lock().unwrap().contains_key(key)
    }
}

impl ObjectStore for MemStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move {
            Ok(self
                .objects
                .lock()
                .unwrap()
                .get(key)
                .map(|bytes| bytes.len() as u64))
        })
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut objects = self.objects.lock().unwrap();
            match objects.get(from).cloned() {
                Some(bytes) => {
                    objects.insert(to.to_owned(), bytes);
                    Ok(())
                }
                None => Err(StoreError::Missing),
            }
        })
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async move {
            let objects = self.objects.lock().unwrap();
            let bytes = objects.get(key).ok_or(StoreError::Missing)?;
            Ok(VerifiedObject {
                length: bytes.len() as u64,
                sha256: [0_u8; 32],
                prefix: bytes.clone(),
                content_type: None,
                content_disposition: None,
            })
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.objects.lock().unwrap().remove(key);
            Ok(())
        })
    }
}

/// More connections than any race here has sides, and each side holds one at a time.
const POOL_SIZE: u32 = 8;

/// A pool of its own on the test database, its backends named `application_name`. Every
/// connection is open on return, because opening one counts against the acquire limit: on a
/// busy machine the sides of a race that opened theirs at once ran into it.
pub async fn server_pool(db: &TestDb, application_name: &str) -> PgPool {
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let options = PgConnectOptions::from_str(&url)
        .unwrap()
        .database(db.db_name())
        .application_name(application_name);
    let pool = PgPoolOptions::new()
        .max_connections(POOL_SIZE)
        .acquire_timeout(Duration::from_secs(3))
        .connect_with(options)
        .await
        .unwrap();
    let started = std::time::Instant::now();
    let mut open = Vec::new();
    for _ in 0..POOL_SIZE {
        open.push(pool.acquire().await.unwrap());
    }
    drop(open);
    eprintln!("{POOL_SIZE} connections open in {:?}", started.elapsed());
    pool
}

pub async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Race Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

pub async fn member(pool: &PgPool, org_id: Uuid, role: OrgRole) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Race Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let email = format!("{}@race.test", user.simple());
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
        .bind(org_id)
        .bind(user)
        .bind(role.as_str())
        .execute(pool)
        .await
        .unwrap();
    let tuples = org_role_tuples(org_id, user, role).unwrap();
    if !tuples.is_empty() {
        let ctx = AuditContext {
            actor: Actor::system(),
            request_id: None,
        };
        let mut tx = pool.begin().await.unwrap();
        PgTupleWriter::write(&mut tx, OrgId::new(org_id).unwrap(), &ctx, &tuples)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    user
}

/// Polls until at least `waiting` backends of this test's database are waiting
/// on a lock, so the contenders are provably queued before the holder releases.
pub async fn wait_until_waiting(pool: &PgPool, waiting: i64) {
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    loop {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() \
               AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if count >= waiting {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "only {count} backend(s) waiting on a lock, wanted {waiting}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}
