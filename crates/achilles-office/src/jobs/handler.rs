//! The work of one job, in two phases, and the guards around calling it.

use std::any::Any;
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};

use achilles_db::BoxFuture;
use sqlx::PgConnection;
use uuid::Uuid;

use super::model::OfficeImportJob;
use crate::error::OfficeError;
use crate::payload::Dropped;

/// The output of [`OfficeImportHandler::prepare`], carried into
/// [`OfficeImportHandler::commit`]. Opaque by design: only the handler that prepared it
/// reads it back, usually via [`PreparedImport::into_inner`] and `downcast`.
pub struct PreparedImport {
    inner: Box<dyn Any + Send>,
    dropped: Vec<Dropped>,
}

impl PreparedImport {
    #[must_use]
    pub fn new<T: Any + Send>(value: T) -> Self {
        Self::with_dropped(value, Vec::new())
    }

    /// With what the file has and the import leaves out, stored on the job when it succeeds.
    #[must_use]
    pub fn with_dropped<T: Any + Send>(value: T, dropped: Vec<Dropped>) -> Self {
        Self {
            inner: Box::new(value),
            dropped,
        }
    }

    #[must_use]
    pub fn into_inner(self) -> Box<dyn Any + Send> {
        self.inner
    }

    pub(super) fn dropped(&self) -> &[Dropped] {
        &self.dropped
    }
}

/// The work one import job runs, in two phases so asset creation is atomic with settlement.
///
/// `prepare` reads the source blob and runs the safety guard outside the settlement
/// transaction; it must not create assets, and it is dropped when the job is cancelled.
/// `commit` runs inside that transaction (claim verified, locks held) and creates the result
/// asset, returning its id; an error there rolls its writes back to a savepoint and settles
/// the job `failed`.
pub trait OfficeImportHandler: Send + Sync {
    fn prepare<'a>(
        &'a self,
        job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<PreparedImport, OfficeError>>;

    /// Runs first in the settlement transaction, after the organization row and before the
    /// storage row: the place to lock what `commit` writes into, in the global lock order. An
    /// error fails the job; [`OfficeError::Internal`] leaves it for the lease recovery.
    fn lock_target<'a>(
        &'a self,
        _tx: &'a mut PgConnection,
        _job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<(), OfficeError>> {
        Box::pin(async { Ok(()) })
    }

    fn commit<'a>(
        &'a self,
        tx: &'a mut PgConnection,
        job: &'a OfficeImportJob,
        prepared: PreparedImport,
    ) -> BoxFuture<'a, Result<Uuid, OfficeError>>;
}

fn panicked() -> OfficeError {
    OfficeError::Internal("office import handler panicked during prepare".to_owned())
}

/// `prepare` with a panic turned into an error, also one before it returns its future.
pub(super) async fn guarded_prepare(
    handler: &dyn OfficeImportHandler,
    job: &OfficeImportJob,
) -> Result<PreparedImport, OfficeError> {
    let constructed =
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler.prepare(job)));
    let future = constructed.map_err(|_| panicked())?;
    CatchUnwind {
        inner: Box::pin(future),
    }
    .await
    .map_err(|_| panicked())?
}

/// Runs the handler's `commit` behind a savepoint: a domain error rolls its writes back
/// before the job is settled `failed` in the same transaction.
pub(super) async fn run_handler_commit(
    tx: &mut PgConnection,
    handler: &dyn OfficeImportHandler,
    job: &OfficeImportJob,
    prepared: PreparedImport,
) -> Result<Uuid, OfficeError> {
    sqlx::query("SAVEPOINT office_commit")
        .execute(&mut *tx)
        .await?;
    // UFCS on purpose: the request-transaction scan reads `.commit(` as a transaction
    // commit, and the savepoint release must follow this handler call.
    match OfficeImportHandler::commit(handler, &mut *tx, job, prepared).await {
        Ok(asset_id) => {
            sqlx::query("RELEASE SAVEPOINT office_commit")
                .execute(&mut *tx)
                .await?;
            Ok(asset_id)
        }
        Err(err) => {
            sqlx::query("ROLLBACK TO SAVEPOINT office_commit")
                .execute(&mut *tx)
                .await?;
            Err(err)
        }
    }
}

/// A future that turns a panic during polling into `Err(payload)` instead of unwinding the
/// worker. `Pin<Box<F>>` is always `Unpin`, so the projection needs no unsafe code. This
/// replaces `FutureExt::catch_unwind`, which would need a dependency this crate must not add.
struct CatchUnwind<F: Future> {
    inner: Pin<Box<F>>,
}

impl<F: Future> Future for CatchUnwind<F> {
    type Output = Result<F::Output, Box<dyn Any + Send>>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.get_mut();
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            this.inner.as_mut().poll(cx)
        })) {
            Ok(poll) => poll.map(Ok),
            Err(payload) => Poll::Ready(Err(payload)),
        }
    }
}
