//! Retry of create/update transactions on deadlock (`40P01`), serialization
//! failure (`40001`), or a concurrent team deletion racing with a write into
//! that team (`23503` on `fk_calendar_events_team`). A room exclusion
//! violation (`23P01`) maps to `RoomBookingConflict` and is never retried.

use std::future::Future;

use achilles_contacts::ContactsError;

use super::error::CalendarError;

pub(super) const MAX_TX_ATTEMPTS: u32 = 3;
const FK_CALENDAR_EVENTS_TEAM: &str = "fk_calendar_events_team";

/// Whether a failed create/update transaction hit a deadlock (`40P01`), a serialization
/// failure (`40001`), or a foreign-key violation (`23503`) on `fk_calendar_events_team`
/// (a concurrent team deletion committed before this write) and may safely run again on
/// a fresh transaction. Other `23503` constraints and room exclusion violations (`23P01`)
/// are never retryable.
pub(super) fn is_retryable_tx_error(err: &CalendarError) -> bool {
    matches!(
        err,
        CalendarError::Contacts(ContactsError::Database(sqlx::Error::Database(db)))
            if matches!(db.code().as_deref(), Some("40P01") | Some("40001"))
                || (db.code().as_deref() == Some("23503")
                    && db.constraint() == Some(FK_CALENDAR_EVENTS_TEAM))
    )
}

/// Runs `run` until it succeeds, fails with a non-retryable error, or exhausts
/// [`MAX_TX_ATTEMPTS`] attempts in total; the last error is returned. No delay.
pub(super) async fn with_tx_retry<T, F, Fut>(mut run: F) -> Result<T, CalendarError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, CalendarError>>,
{
    let mut attempt = 0;
    loop {
        match run().await {
            Ok(value) => return Ok(value),
            Err(err) => {
                attempt += 1;
                if attempt >= MAX_TX_ATTEMPTS || !is_retryable_tx_error(&err) {
                    return Err(err);
                }
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::{is_retryable_tx_error, with_tx_retry};
    use crate::events::error::CalendarError;

    #[derive(Debug)]
    struct FakeDbErr {
        code: &'static str,
        constraint: Option<&'static str>,
    }

    impl std::fmt::Display for FakeDbErr {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "{}", self.code)
        }
    }

    impl std::error::Error for FakeDbErr {}

    impl sqlx::error::DatabaseError for FakeDbErr {
        fn message(&self) -> &str {
            self.code
        }

        fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
            Some(std::borrow::Cow::Borrowed(self.code))
        }

        fn constraint(&self) -> Option<&str> {
            self.constraint
        }

        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }

        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync> {
            self
        }
    }

    fn db_err_with_constraint(
        code: &'static str,
        constraint: Option<&'static str>,
    ) -> CalendarError {
        CalendarError::Contacts(achilles_contacts::ContactsError::Database(
            sqlx::Error::Database(Box::new(FakeDbErr { code, constraint })),
        ))
    }

    fn db_err(code: &'static str) -> CalendarError {
        db_err_with_constraint(code, None)
    }

    #[test]
    fn only_deadlock_and_serialization_codes_are_retryable() {
        assert!(is_retryable_tx_error(&db_err("40P01")));
        assert!(is_retryable_tx_error(&db_err("40001")));
        assert!(!is_retryable_tx_error(&db_err("23P01")));
        assert!(!is_retryable_tx_error(&db_err("23505")));
    }

    #[test]
    fn only_team_foreign_key_violation_is_retryable() {
        assert!(is_retryable_tx_error(&db_err_with_constraint(
            "23503",
            Some("fk_calendar_events_team"),
        )));
        assert!(!is_retryable_tx_error(&db_err_with_constraint(
            "23503",
            Some("fk_calendar_events_room"),
        )));
        assert!(!is_retryable_tx_error(&db_err_with_constraint(
            "23503",
            Some("fk_calendar_events_organizer"),
        )));
        assert!(!is_retryable_tx_error(&db_err_with_constraint(
            "23503", None,
        )));
    }

    #[test]
    fn non_database_and_conflict_errors_are_not_retryable() {
        assert!(!is_retryable_tx_error(&CalendarError::RoomBookingConflict));
        let timeout = CalendarError::Contacts(achilles_contacts::ContactsError::Database(
            sqlx::Error::PoolTimedOut,
        ));
        assert!(!is_retryable_tx_error(&timeout));
    }

    #[tokio::test]
    async fn always_deadlocking_closure_is_called_exactly_three_times() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let result = with_tx_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Err::<(), CalendarError>(db_err("40P01"))
            }
        })
        .await;
        assert!(result.is_err());
        assert!(is_retryable_tx_error(result.as_ref().unwrap_err()));
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn two_deadlocks_then_success_returns_ok_after_three_calls() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let result = with_tx_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                if counter.fetch_add(1, Ordering::SeqCst) < 2 {
                    Err::<u32, CalendarError>(db_err("40P01"))
                } else {
                    Ok(7)
                }
            }
        })
        .await;
        assert_eq!(result.unwrap(), 7);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn conflict_error_is_called_once() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let result = with_tx_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Err::<(), CalendarError>(CalendarError::RoomBookingConflict)
            }
        })
        .await;
        assert!(matches!(result, Err(CalendarError::RoomBookingConflict)));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn team_fk_violation_retries_and_other_fk_does_not() {
        let team_calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&team_calls);
        let result = with_tx_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err::<(), CalendarError>(db_err_with_constraint(
                        "23503",
                        Some("fk_calendar_events_team"),
                    ))
                } else {
                    Err(achilles_contacts::ContactsError::field(
                        "/teamId",
                        "invalid",
                        "Team does not exist in this organization.",
                    )
                    .into())
                }
            }
        })
        .await;
        assert!(matches!(
            result,
            Err(CalendarError::Contacts(
                achilles_contacts::ContactsError::Invalid(_)
            ))
        ));
        assert_eq!(team_calls.load(Ordering::SeqCst), 2);

        let room_calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&room_calls);
        let result = with_tx_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Err::<(), CalendarError>(db_err_with_constraint(
                    "23503",
                    Some("fk_calendar_events_room"),
                ))
            }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(room_calls.load(Ordering::SeqCst), 1);
    }
}
