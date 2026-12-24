//! Adapter from [`achilles_blobs::ObjectStore`] to [`achilles_meetings::RecordingPurgeStore`].

use std::sync::Arc;

use achilles_blobs::{ObjectStore, StoreError, UploadMarker};
use achilles_meetings::{
    BoxFuture, OpenUpload, OpenUploadsPage, PurgeObjectPage, RecordingPurgeStore,
    RecordingStoreError,
};

/// [`RecordingPurgeStore`] over the server's object store. It adds no time limit: the purge
/// bounds each call.
#[derive(Clone)]
pub struct ObjectStoreRecordingPurgeStore {
    store: Arc<dyn ObjectStore>,
}

impl ObjectStoreRecordingPurgeStore {
    /// Wraps `store` for use by the recording purge.
    #[must_use]
    pub fn new(store: Arc<dyn ObjectStore>) -> Self {
        Self { store }
    }
}

impl RecordingPurgeStore for ObjectStoreRecordingPurgeStore {
    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        continuation: Option<&'a str>,
    ) -> BoxFuture<'a, Result<PurgeObjectPage, RecordingStoreError>> {
        Box::pin(async move {
            let page = self
                .store
                .list_prefix(prefix, continuation)
                .await
                .map_err(map_store_error)?;
            Ok(PurgeObjectPage {
                objects: page
                    .objects
                    .into_iter()
                    .map(|object| (object.key, Some(object.last_modified_ms)))
                    .collect(),
                next: page.next_continuation_token,
            })
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), RecordingStoreError>> {
        Box::pin(async move {
            match self.store.delete(key).await {
                // An object the store no longer has needs no delete.
                Ok(()) | Err(StoreError::Missing) => Ok(()),
                Err(err) => Err(map_store_error(err)),
            }
        })
    }

    fn list_multipart_uploads<'a>(
        &'a self,
        prefix: &'a str,
        after: Option<&'a OpenUpload>,
    ) -> BoxFuture<'a, Result<OpenUploadsPage, RecordingStoreError>> {
        Box::pin(async move {
            let marker = after.map(|upload| UploadMarker {
                key: upload.key.clone(),
                upload_id: upload.upload_id.clone(),
            });
            let page = self
                .store
                .list_multipart_uploads(prefix, marker.as_ref())
                .await
                .map_err(map_store_error)?;
            Ok(OpenUploadsPage {
                uploads: page
                    .uploads
                    .into_iter()
                    .map(|upload| {
                        let started_ms = upload.initiated_ms;
                        let upload = OpenUpload {
                            key: upload.key,
                            upload_id: upload.upload_id,
                        };
                        (upload, started_ms)
                    })
                    .collect(),
                next: page.next.map(|marker| OpenUpload {
                    key: marker.key,
                    upload_id: marker.upload_id,
                }),
            })
        })
    }

    fn abort_multipart<'a>(
        &'a self,
        key: &'a str,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<(), RecordingStoreError>> {
        Box::pin(async move {
            match self.store.abort_multipart(key, upload_id).await {
                // An upload the store no longer has needs no abort.
                Ok(()) | Err(StoreError::NoSuchUpload) => Ok(()),
                Err(err) => Err(map_store_error(err)),
            }
        })
    }
}

/// Every failure is worth another pass: the purge tries again on its own schedule.
fn map_store_error(err: StoreError) -> RecordingStoreError {
    RecordingStoreError::Unavailable(err.to_string())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::sync::Mutex;

    use achilles_blobs::{ListedObject, ListedPage, UnfinishedUpload, UploadsPage, VerifiedObject};

    use super::*;

    /// Answers every call from a script and records what it was asked.
    #[derive(Default)]
    struct Scripted {
        asked: Mutex<Vec<String>>,
        delete: Mutex<Option<StoreError>>,
        abort: Mutex<Option<StoreError>>,
    }

    impl ObjectStore for Scripted {
        fn head<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
            Box::pin(async { Ok(None) })
        }

        fn copy<'a>(
            &'a self,
            _from: &'a str,
            _to: &'a str,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async { Err(StoreError::Missing) })
        }

        fn read_verified<'a>(
            &'a self,
            _key: &'a str,
            _max_bytes: u64,
        ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
            Box::pin(async { Err(StoreError::Missing) })
        }

        fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                self.asked.lock().unwrap().push(format!("delete {key}"));
                self.delete.lock().unwrap().take().map_or(Ok(()), Err)
            })
        }

        fn list_prefix<'a>(
            &'a self,
            prefix: &'a str,
            continuation_token: Option<&'a str>,
        ) -> BoxFuture<'a, Result<ListedPage, StoreError>> {
            Box::pin(async move {
                self.asked
                    .lock()
                    .unwrap()
                    .push(format!("list {prefix} {continuation_token:?}"));
                Ok(ListedPage {
                    objects: vec![ListedObject {
                        key: format!("{prefix}a"),
                        last_modified_ms: 1_700_000_000_123,
                        size: 1,
                    }],
                    next_continuation_token: Some("next".to_owned()),
                })
            })
        }

        fn abort_multipart<'a>(
            &'a self,
            key: &'a str,
            upload_id: &'a str,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                self.asked
                    .lock()
                    .unwrap()
                    .push(format!("abort {key} {upload_id}"));
                self.abort.lock().unwrap().take().map_or(Ok(()), Err)
            })
        }

        fn list_multipart_uploads<'a>(
            &'a self,
            prefix: &'a str,
            after: Option<&'a UploadMarker>,
        ) -> BoxFuture<'a, Result<UploadsPage, StoreError>> {
            Box::pin(async move {
                self.asked
                    .lock()
                    .unwrap()
                    .push(format!("uploads {prefix} {after:?}"));
                Ok(UploadsPage {
                    uploads: [("b", Some(1_700_000_000_456)), ("c", None)]
                        .map(|(name, initiated_ms)| UnfinishedUpload {
                            key: format!("{prefix}{name}"),
                            upload_id: "u1".to_owned(),
                            initiated_ms,
                        })
                        .to_vec(),
                    next: Some(UploadMarker {
                        key: format!("{prefix}b"),
                        upload_id: "u1".to_owned(),
                    }),
                })
            })
        }
    }

    #[tokio::test]
    async fn pages_carry_their_keys_and_their_marker_both_ways() {
        let inner = Arc::new(Scripted::default());
        let store = ObjectStoreRecordingPurgeStore::new(inner.clone());

        let page = store.list_prefix("p/", Some("token")).await.unwrap();
        let keys: Vec<&str> = page.objects.iter().map(|(key, _)| key.as_str()).collect();
        assert_eq!(keys, ["p/a"]);
        assert_eq!(page.next.as_deref(), Some("next"));

        let first = OpenUpload {
            key: "p/b".to_owned(),
            upload_id: "u1".to_owned(),
        };
        let uploads = store.list_multipart_uploads("p/", None).await.unwrap();
        let second = OpenUpload {
            key: "p/c".to_owned(),
            upload_id: "u1".to_owned(),
        };
        let listed: Vec<&OpenUpload> = uploads.uploads.iter().map(|(upload, _)| upload).collect();
        assert_eq!(listed, [&first, &second]);
        assert_eq!(uploads.next, Some(first.clone()));
        store
            .list_multipart_uploads("p/", Some(&first))
            .await
            .unwrap();

        assert_eq!(
            *inner.asked.lock().unwrap(),
            [
                "list p/ Some(\"token\")".to_owned(),
                "uploads p/ None".to_owned(),
                "uploads p/ Some(UploadMarker { key: \"p/b\", upload_id: \"u1\" })".to_owned(),
            ]
        );
    }

    #[tokio::test]
    async fn every_entry_of_a_listing_carries_the_time_the_store_gives_for_it() {
        let store = ObjectStoreRecordingPurgeStore::new(Arc::new(Scripted::default()));

        let page = store.list_prefix("p/", None).await.unwrap();
        let times: Vec<Option<i64>> = page.objects.iter().map(|(_, time)| *time).collect();
        assert_eq!(times, [Some(1_700_000_000_123)]);

        // The store gives no time for the second upload.
        let page = store.list_multipart_uploads("p/", None).await.unwrap();
        let times: Vec<Option<i64>> = page.uploads.iter().map(|(_, time)| *time).collect();
        assert_eq!(times, [Some(1_700_000_000_456), None]);
    }

    #[tokio::test]
    async fn an_object_or_upload_that_is_already_gone_counts_as_done() {
        let inner = Arc::new(Scripted::default());
        let store = ObjectStoreRecordingPurgeStore::new(inner.clone());

        *inner.delete.lock().unwrap() = Some(StoreError::Missing);
        assert_eq!(store.delete("p/a").await, Ok(()));
        *inner.abort.lock().unwrap() = Some(StoreError::NoSuchUpload);
        assert_eq!(store.abort_multipart("p/b", "u1").await, Ok(()));

        *inner.delete.lock().unwrap() = Some(StoreError::Timeout);
        assert!(matches!(
            store.delete("p/a").await,
            Err(RecordingStoreError::Unavailable(_))
        ));
        *inner.abort.lock().unwrap() = Some(StoreError::Upstream("503".to_owned()));
        assert!(matches!(
            store.abort_multipart("p/b", "u1").await,
            Err(RecordingStoreError::Unavailable(_))
        ));
        assert_eq!(store.delete("p/a").await, Ok(()));
        assert_eq!(store.abort_multipart("p/b", "u1").await, Ok(()));
    }
}
