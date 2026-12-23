//! The legal hold double of the thinning modules: it holds, fails, or runs code at a chosen
//! question, which is how a test acts between the steps of a pass. Written before the build; do not
//! edit to make a test pass.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use achilles_core::workspace_hooks::{BoxFuture, LegalHoldGuard, StorageHookError};
use sqlx::PgConnection;
use uuid::Uuid;

/// When a [`Hold`] double acts. A pass asks about a file once while it looks for work, and once
/// more in every transaction that deletes, under the lock of the asset.
pub const LOOKING: usize = 1;
pub const DELETING: usize = 2;

type Act = Box<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>;

/// A legal hold double: holds some assets, fails for some, and runs an act the `at`-th time it is
/// asked about an asset.
#[derive(Default)]
pub struct Hold {
    held: BTreeSet<Uuid>,
    /// Asked about one of these the `at`-th time or later, it fails.
    fails: Vec<(Uuid, usize)>,
    /// Asked about this one for exactly the `at`-th time, it fails.
    fails_once: Option<(Uuid, usize)>,
    /// Holds this asset from the `at`-th time it is asked about it.
    held_from: Option<(Uuid, usize)>,
    act: Option<(Uuid, usize, Act)>,
    /// Holds this asset once the flag is set.
    placed: Option<(Uuid, Arc<AtomicBool>)>,
    asked: Mutex<HashMap<Uuid, usize>>,
}

impl Hold {
    pub fn on(held: &[Uuid]) -> Self {
        Self {
            held: held.iter().copied().collect(),
            ..Self::default()
        }
    }

    pub fn failing(fails: &[(Uuid, usize)]) -> Self {
        Self {
            fails: fails.to_vec(),
            ..Self::default()
        }
    }

    /// Fails only the `at`-th time it is asked about `asset`.
    pub fn failing_once(asset: Uuid, at: usize) -> Self {
        Self {
            fails_once: Some((asset, at)),
            ..Self::default()
        }
    }

    pub fn late(asset: Uuid, at: usize) -> Self {
        Self {
            held_from: Some((asset, at)),
            ..Self::default()
        }
    }

    /// Holds `asset` as soon as somebody sets `flag`.
    pub fn placed(asset: Uuid, flag: Arc<AtomicBool>) -> Self {
        Self {
            placed: Some((asset, flag)),
            ..Self::default()
        }
    }

    /// Holds nothing and runs `act` the `at`-th time it is asked about `asset`.
    pub fn acting<F>(asset: Uuid, at: usize, act: F) -> Self
    where
        F: Fn() -> BoxFuture<'static, ()> + Send + Sync + 'static,
    {
        Self {
            act: Some((asset, at, Box::new(act))),
            ..Self::default()
        }
    }

    /// Also fails about `asset`, from the `at`-th time on.
    pub fn fail_from(&mut self, asset: Uuid, at: usize) {
        self.fails.push((asset, at));
    }

    /// How often it was asked about `asset`.
    pub fn times(&self, asset: Uuid) -> usize {
        self.asked.lock().unwrap().get(&asset).copied().unwrap_or(0)
    }
}

impl LegalHoldGuard<PgConnection> for Hold {
    fn held<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        object_type: &'a str,
        object_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async move {
            assert_eq!(object_type, "asset");
            let mut held = Vec::new();
            for id in object_ids {
                let time = {
                    let mut asked = self.asked.lock().unwrap();
                    let time = asked.entry(*id).or_insert(0);
                    *time += 1;
                    *time
                };
                let fails = self
                    .fails
                    .iter()
                    .any(|(asset, at)| asset == id && time >= *at);
                if fails || self.fails_once == Some((*id, time)) {
                    return Err(StorageHookError {
                        hook: "legal-hold-double",
                        message: "the hold could not be read".to_owned(),
                        is_retryable: true,
                    });
                }
                if let Some((asset, at, act)) = &self.act
                    && (asset, *at) == (id, time)
                {
                    act().await;
                }
                let is_late = self
                    .held_from
                    .is_some_and(|(asset, at)| asset == *id && time >= at);
                let is_placed = self
                    .placed
                    .as_ref()
                    .is_some_and(|(asset, flag)| asset == id && flag.load(Ordering::SeqCst));
                if is_late || is_placed || self.held.contains(id) {
                    held.push(*id);
                }
            }
            Ok(held)
        })
    }
}
