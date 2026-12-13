//! A `following` split whose first provision try ends in a lock timeout tries
//! once more and still links the new series; two lock-timeout failures in a
//! row leave the new series without a link and the split still answers
//! success. The wrapper below stands in for PostgreSQL's 55P03 by answering
//! the text a real lock timeout carries.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use achilles_calendar::{EventService, UpdateEvent};
use achilles_core::meetings::{
    BoxFuture, ConferenceError, ConferenceLink, ConferenceProvisioner, ProvisionConferenceRequest,
};

use super::occurrence_conference::{
    FakeProvisioner, OCC, linked_series, meeting_id_of, member, row_conference,
};
use super::pg::TestDb;
use super::setup_org_and_users;

/// Forwards to the fake provisioner, except that the next `failures` provision
/// calls fail with a lock-timeout internal error.
struct FailProvisioner {
    inner: Arc<FakeProvisioner>,
    failures: AtomicUsize,
}

impl FailProvisioner {
    fn new(inner: Arc<FakeProvisioner>) -> Self {
        Self {
            inner,
            failures: AtomicUsize::new(0),
        }
    }

    fn fail_next(&self, count: usize) {
        self.failures.store(count, Ordering::SeqCst);
    }
}

impl ConferenceProvisioner for FailProvisioner {
    fn provision<'a>(
        &'a self,
        request: ProvisionConferenceRequest,
    ) -> BoxFuture<'a, Result<ConferenceLink, ConferenceError>> {
        Box::pin(async move {
            if self.failures.load(Ordering::SeqCst) > 0 {
                self.failures.fetch_sub(1, Ordering::SeqCst);
                return Err(ConferenceError::Internal(
                    "error returned from database: canceling statement due to lock timeout"
                        .to_owned(),
                ));
            }
            self.inner.provision(request).await
        })
    }

    fn cancel<'a>(
        &'a self,
        org_id: uuid::Uuid,
        meeting_id: uuid::Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.cancel(org_id, meeting_id)
    }

    fn event_cancelled<'a>(
        &'a self,
        org_id: uuid::Uuid,
        meeting_id: uuid::Uuid,
    ) -> BoxFuture<'a, Result<(), ConferenceError>> {
        self.inner.event_cancelled(org_id, meeting_id)
    }
}

fn keep_link_split(at: usize) -> UpdateEvent {
    UpdateEvent {
        edit_scope: Some("following".to_owned()),
        instance_start: Some(OCC[at].to_owned()),
        title: Some(Some("Part two".to_owned())),
        ..Default::default()
    }
}

/// One linked weekly series split at the third occurrence; the wrapper fails
/// `failures` provisions from the split on, and the new master's stored
/// conference is returned. The split update itself must always succeed.
async fn split_with_failures(failures: usize) -> Option<serde_json::Value> {
    let db = TestDb::new().await;
    let (org_id, owner, _guest) = setup_org_and_users(&db.pool).await;
    let att = member(&db.pool, org_id).await;
    let wrapper = Arc::new(FailProvisioner::new(Arc::new(FakeProvisioner::new())));
    let svc = EventService::new(db.pool.clone()).with_conference(wrapper.clone());
    let (master, _master_conf, _meeting) =
        linked_series(&svc, &owner, vec![att.user_id.to_string()]).await;

    wrapper.fail_next(failures);
    let new_master = svc
        .update(&owner, master.id, keep_link_split(2))
        .await
        .unwrap();
    let stored = row_conference(&db.pool, org_id, new_master.id).await;
    assert_eq!(
        new_master.conference, stored,
        "the split answer names the stored link"
    );
    db.finish().await;
    stored
}

#[tokio::test]
async fn split_retries_once_after_a_lock_timeout_and_links_the_new_series() {
    let stored = split_with_failures(1)
        .await
        .expect("one lock-timeout failure still links the new series");
    let _meeting = meeting_id_of(&Some(stored));
}

#[tokio::test]
async fn split_with_two_lock_timeouts_answers_without_a_link() {
    assert_eq!(
        split_with_failures(2).await,
        None,
        "two lock-timeout failures leave the new series without a link"
    );
}
