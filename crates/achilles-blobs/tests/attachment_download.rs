#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Integration tests for [`BlobService::download_attachment`] (`--features pg-tests`).

#[cfg(feature = "pg-tests")]
#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[cfg(feature = "pg-tests")]
mod pg_suite {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use achilles_blobs::{
        BlobError, BlobService, BoxFuture, Caller, NewBlob, ObjectStore, StoreError,
        VerifiedObject, content_disposition, staging_key,
    };
    use achilles_core::request_id::RequestId;
    use achilles_core::s3_config::S3Config;
    use achilles_perm::PgPermissionService;
    use sha2_011::{Digest, Sha256};
    use uuid::Uuid;

    use super::pg::TestDb;

    #[derive(Clone)]
    struct FakeObject {
        bytes: Vec<u8>,
        content_type: Option<String>,
        content_disposition: Option<String>,
    }

    #[derive(Clone, Default)]
    struct FakeStore {
        objects: Arc<Mutex<HashMap<String, FakeObject>>>,
    }

    impl FakeStore {
        fn put(&self, key: &str, bytes: &[u8], content_type: &str, filename: &str) {
            self.objects.lock().unwrap().insert(
                key.to_owned(),
                FakeObject {
                    bytes: bytes.to_vec(),
                    content_type: Some(content_type.to_owned()),
                    content_disposition: Some(content_disposition(filename)),
                },
            );
        }
    }

    impl ObjectStore for FakeStore {
        fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
            Box::pin(async move {
                Ok(self
                    .objects
                    .lock()
                    .unwrap()
                    .get(key)
                    .map(|obj| obj.bytes.len() as u64))
            })
        }

        fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                let mut g = self.objects.lock().unwrap();
                let Some(src) = g.get(from).cloned() else {
                    return Err(StoreError::Missing);
                };
                g.insert(to.to_owned(), src);
                Ok(())
            })
        }

        fn read_verified<'a>(
            &'a self,
            key: &'a str,
            max_bytes: u64,
        ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
            Box::pin(async move {
                let g = self.objects.lock().unwrap();
                let Some(obj) = g.get(key) else {
                    return Err(StoreError::Missing);
                };
                let limit = usize::try_from(max_bytes.saturating_add(1)).unwrap_or(usize::MAX);
                let taken = &obj.bytes[..obj.bytes.len().min(limit)];
                let digest: [u8; 32] = Sha256::digest(taken).into();
                Ok(VerifiedObject {
                    length: taken.len() as u64,
                    sha256: digest,
                    prefix: taken[..taken.len().min(achilles_blobs::sniff::SNIFF_PREFIX_BYTES)]
                        .to_vec(),
                    content_type: obj.content_type.clone(),
                    content_disposition: obj.content_disposition.clone(),
                })
            })
        }

        fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                self.objects.lock().unwrap().remove(key);
                Ok(())
            })
        }

        fn put_with_content_disposition<'a>(
            &'a self,
            key: &'a str,
            bytes: bytes::Bytes,
            content_type: &'a str,
            content_disposition: Option<&'a str>,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                self.objects.lock().unwrap().insert(
                    key.to_owned(),
                    FakeObject {
                        bytes: bytes.to_vec(),
                        content_type: Some(content_type.to_owned()),
                        content_disposition: content_disposition.map(ToOwned::to_owned),
                    },
                );
                Ok(())
            })
        }
    }

    async fn create_org(db: &TestDb, name: &str) -> Uuid {
        let org_id = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(org_id)
            .bind(name)
            .execute(&db.pool)
            .await
            .unwrap();
        org_id
    }

    async fn create_user(db: &TestDb, org_id: Uuid, role: &str) -> Uuid {
        let user_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, 'User', '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
        )
        .bind(user_id)
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(org_id)
            .bind(user_id)
            .bind(role)
            .execute(&db.pool)
            .await
            .unwrap();
        user_id
    }

    #[tokio::test]
    async fn download_attachment_presigns_without_blob_tuple_and_audits_in_downloader_org() {
        let db = TestDb::new().await;
        let perm = Arc::new(PgPermissionService::new(db.pool.clone()));
        let store = Arc::new(FakeStore::default());
        let service = BlobService::new(
            db.pool.clone(),
            perm,
            store.clone(),
            S3Config {
                endpoint: "http://s3.internal:8333".to_owned(),
                public_endpoint: "https://blobs.example.test".to_owned(),
                bucket: "achilles-test".to_owned(),
                region: "us-east-1".to_owned(),
                access_key_id: "test-key".to_owned(),
                secret_access_key: "test-secret".to_owned(),
                timeout: Duration::from_secs(10),
                upload_ttl: Duration::from_secs(900),
                download_ttl: Duration::from_secs(300),
                max_size_bytes: 26_214_400,
            },
        );

        let org_a = create_org(&db, "Org A").await;
        let org_b = create_org(&db, "Org B").await;
        let uploader_id = create_user(&db, org_a, "member").await;
        let guest_a_id = create_user(&db, org_a, "guest").await;
        let peer_b_id = create_user(&db, org_b, "member").await;

        let data = b"contract attachment";
        let uploader = Caller {
            org_id: org_a,
            user_id: uploader_id,
            is_guest: false,
            request_id: Some(RequestId::from_header(Some("req-upload"))),
        };
        let created = service
            .create(
                &uploader,
                NewBlob {
                    filename: "draft.txt".to_owned(),
                    content_type: "text/plain".to_owned(),
                    size_bytes: i64::try_from(data.len()).unwrap(),
                    sha256: hex::encode(Sha256::digest(data)),
                },
            )
            .await
            .unwrap();

        // Pending blob cannot be downloaded as attachment.
        let guest_a = Caller {
            org_id: org_a,
            user_id: guest_a_id,
            is_guest: true,
            request_id: Some(RequestId::from_header(Some("req-guest-dl"))),
        };
        assert!(matches!(
            service
                .download_attachment(&guest_a, org_a, created.blob.id)
                .await,
            Err(BlobError::Conflict)
        ));

        store.put(
            &staging_key(org_a, created.blob.id),
            data,
            "text/plain",
            "draft.txt",
        );
        service.complete(&uploader, created.blob.id).await.unwrap();

        // Guest in org A has no blob tuple, yet download_attachment succeeds and audits actor=guest.
        let guest_dl = service
            .download_attachment(&guest_a, org_a, created.blob.id)
            .await
            .unwrap();
        assert_eq!(guest_dl.blob.id, created.blob.id);
        assert!(guest_dl.download.url.contains("blobs.example.test"));

        // External peer in org B has no blob tuple and is in another org, yet succeeds and audits
        // in org B with actor=peer_b.
        let peer_b = Caller {
            org_id: org_b,
            user_id: peer_b_id,
            is_guest: false,
            request_id: Some(RequestId::from_header(Some("req-peer-dl"))),
        };
        let peer_dl = service
            .download_attachment(&peer_b, org_a, created.blob.id)
            .await
            .unwrap();
        assert_eq!(peer_dl.blob.id, created.blob.id);

        let audits: Vec<(Uuid, String, Uuid)> = sqlx::query_as(
            "SELECT org_id, actor_type, actor_id FROM audit_logs \
             WHERE action = 'blob.download_issued' AND object_id = $1 \
             ORDER BY created_at ASC",
        )
        .bind(created.blob.id)
        .fetch_all(&db.pool)
        .await
        .unwrap();
        assert_eq!(
            audits,
            vec![
                (org_a, "guest".to_owned(), guest_a_id),
                (org_b, "user".to_owned(), peer_b_id),
            ]
        );

        // Wrong blob org or unknown id returns NotFound.
        assert!(matches!(
            service
                .download_attachment(&peer_b, org_b, created.blob.id)
                .await,
            Err(BlobError::NotFound)
        ));
        assert!(matches!(
            service
                .download_attachment(&peer_b, org_a, Uuid::nil())
                .await,
            Err(BlobError::NotFound)
        ));

        db.finish().await;
    }
}
