//! An object store in memory, which the real upload, completion and reclaim code work against, so
//! these tests need no S3.

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use achilles_blobs::{BoxFuture, ObjectStore, StoreError, VerifiedObject};
use achilles_core::s3_config::S3Config;
use bytes::Bytes;
use sha2_011::{Digest, Sha256};
use tokio::sync::watch;

#[derive(Clone)]
pub struct Object {
    pub bytes: Vec<u8>,
    pub content_type: String,
    pub disposition: Option<String>,
}

/// Objects by key. While `hold` is set, a server-side `put` (the thumbnail) waits for `release`.
pub struct MemStore {
    objects: Mutex<HashMap<String, Object>>,
    pub hold: AtomicBool,
    pub puts: AtomicUsize,
    pub release: watch::Sender<bool>,
}

impl MemStore {
    pub fn new() -> Self {
        Self {
            objects: Mutex::default(),
            hold: AtomicBool::new(false),
            puts: AtomicUsize::new(0),
            release: watch::channel(false).0,
        }
    }

    fn get(&self, key: &str) -> Option<Object> {
        self.objects.lock().unwrap().get(key).cloned()
    }

    pub fn insert(&self, key: String, object: Object) {
        self.objects.lock().unwrap().insert(key, object);
    }
}

impl ObjectStore for MemStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move { Ok(self.get(key).map(|object| object.bytes.len() as u64)) })
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let object = self.get(from).ok_or(StoreError::Missing)?;
            self.insert(to.to_owned(), object);
            Ok(())
        })
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async move {
            let object = self.get(key).ok_or(StoreError::Missing)?;
            Ok(VerifiedObject {
                length: object.bytes.len() as u64,
                sha256: Sha256::digest(&object.bytes).into(),
                prefix: object.bytes,
                content_type: Some(object.content_type),
                content_disposition: object.disposition,
            })
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.objects.lock().unwrap().remove(key);
            Ok(())
        })
    }

    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.puts.fetch_add(1, Ordering::SeqCst);
            if self.hold.load(Ordering::SeqCst) {
                let mut released = self.release.subscribe();
                let _ = released.wait_for(|open| *open).await;
            }
            let object = Object {
                bytes: bytes.to_vec(),
                content_type: content_type.to_owned(),
                disposition: None,
            };
            self.insert(key.to_owned(), object);
            Ok(())
        })
    }
}

pub fn s3_config() -> S3Config {
    S3Config {
        endpoint: "http://s3.internal:8333".to_owned(),
        public_endpoint: "https://blobs.example.test".to_owned(),
        bucket: "achilles-test".to_owned(),
        region: "us-east-1".to_owned(),
        access_key_id: "test-key".to_owned(),
        secret_access_key: "test-secret".to_owned(),
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    }
}
