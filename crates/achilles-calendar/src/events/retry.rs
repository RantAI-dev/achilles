//! Retry of create/update transactions on any failure a fresh transaction may
//! clear (the shared rule of `achilles-db`: a failover `57P01`, a deadlock, a
//! lost connection), or a concurrent team deletion racing with a write into
//! that team (`23503` on `fk_calendar_events_team`). A room exclusion
//! violation (`23P01`) maps to `RoomBookingConflict` and is never retried, and
//! neither are the timeouts (`55P03`, `57014`): a lock timeout already waited
//! out the 5 s `lock_timeout` and a statement timeout already waited its own
//! budget, and this loop has no time limit to stop a second long wait.

use std::future::Future;

use achilles_contacts::ContactsError;

use super::error::CalendarError;

pub(super) const MAX_TX_ATTEMPTS: u32 = 3;
const FK_CALENDAR_EVENTS_TEAM: &str = "fk_calendar_events_team";

/// Whether a failed create/update transaction may safely run again on a fresh
/// transaction: only the `Retryable` class of the shared classification
/// ([`achilles_db::retry_class`]) retries here. A `TimedOut` failure — a lock
/// timeout (`55P03`) that already waited out the 5 s `lock_timeout` of
/// `begin_request`, a statement timeout (`57014`), an exhausted pool — is final
/// in this loop, which has no time limit or backoff to absorb a second long
/// wait; callers with a 5 s limit or backoff (the team-delete loop, the
/// Workspace purge) keep retrying those by their own bounds. The class arrives
/// already computed on every wrapped storage error (audit, tuple, conference),
/// so this loop names no SQLSTATE. One named race stays retryable outside the
/// classes: a foreign-key violation (`23503`) on `fk_calendar_events_team`
/// means a concurrent team deletion committed before this write, and the rerun
/// read finds the team gone cleanly. Other `23503` constraints and room
/// exclusion violations (`23P01`) are never retryable. A failed COMMIT is
/// [`ContactsError::CommitUnknown`], so it never retries here either.
pub(super) fn is_retryable_tx_error(err: &CalendarError) -> bool {
    use achilles_core::error::RetryClass;

    match err {
        CalendarError::Contacts(cause) => match cause {
            ContactsError::Database(db_err) => {
                let code = match db_err {
                    sqlx::Error::Database(db) => db.code(),
                    _ => None,
                };
                if code.as_deref() == Some("23503")
                    && matches!(db_err, sqlx::Error::Database(db) if db.constraint() == Some(FK_CALENDAR_EVENTS_TEAM))
                {
                    return true;
                }
                achilles_db::retry_class(db_err) == RetryClass::Retryable
            }
            ContactsError::Audit(audit) => audit.retry_class() == RetryClass::Retryable,
            ContactsError::Perm(perm) => perm.retry_class() == RetryClass::Retryable,
            _ => false,
        },
        CalendarError::ConferenceInternal { retry, .. } => *retry == RetryClass::Retryable,
        _ => false,
    }
}

/// A COMMIT whose connection broke may already have landed; rerunning the whole
/// transaction could save the event twice or meet its own committed row as a
/// conflict. Map it to the never-retried 503 marker instead of a database error.
pub(super) fn commit_failed(err: sqlx::Error) -> CalendarError {
    CalendarError::Contacts(ContactsError::CommitUnknown(err.to_string()))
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
    fn a_failover_is_retryable_and_a_data_refusal_and_a_lock_timeout_are_final() {
        assert!(
            is_retryable_tx_error(&db_err("57P01")),
            "57P01 (admin shutdown / failover) clears on a fresh transaction"
        );
        assert!(
            !is_retryable_tx_error(&db_err("23514")),
            "23514 (check violation) refuses the data on every retry"
        );
        assert!(
            !is_retryable_tx_error(&db_err("55P03")),
            "55P03 already waited out the 5 s lock_timeout and this loop has no time limit, \
             so retrying it would only wait again"
        );
        assert!(
            !is_retryable_tx_error(&db_err("57014")),
            "57014 already waited out its statement budget and this loop has no time limit"
        );
    }

    #[test]
    fn an_audit_or_tuple_failover_retries_by_its_flag_and_a_refusal_does_not() {
        use achilles_audit::AuditError;
        use achilles_contacts::ContactsError;
        use achilles_perm::PermError;

        let sqlx_of = |code: &'static str| {
            sqlx::Error::Database(Box::new(FakeDbErr {
                code,
                constraint: None,
            }))
        };
        assert!(
            is_retryable_tx_error(&CalendarError::Contacts(ContactsError::Audit(
                AuditError::storage(&sqlx_of("57P01"))
            ))),
            "a failover during the audit write clears on a fresh transaction"
        );
        assert!(
            !is_retryable_tx_error(&CalendarError::Contacts(ContactsError::Audit(
                AuditError::storage(&sqlx_of("23514"))
            ))),
            "a check violation during the audit write refuses the data on every retry"
        );
        assert!(
            is_retryable_tx_error(&CalendarError::Contacts(ContactsError::Perm(
                PermError::storage(&sqlx_of("57P01"))
            ))),
            "a failover during a tuple write clears on a fresh transaction"
        );
        assert!(
            !is_retryable_tx_error(&CalendarError::Contacts(ContactsError::Perm(
                PermError::storage(&sqlx_of("23514"))
            ))),
            "a check violation during a tuple write refuses the data on every retry"
        );
        assert!(
            !is_retryable_tx_error(&CalendarError::Contacts(ContactsError::Audit(
                AuditError::storage(&sqlx_of("55P03"))
            ))),
            "a lock timeout during the audit write already waited 5 s; this loop has no \
             time limit, so it stays final even wrapped in the audit error"
        );
        assert!(
            !is_retryable_tx_error(&CalendarError::Contacts(ContactsError::Perm(
                PermError::storage(&sqlx_of("57014"))
            ))),
            "a statement timeout during a tuple write already waited its budget"
        );
        assert!(
            !is_retryable_tx_error(&CalendarError::Contacts(ContactsError::Perm(
                PermError::storage(&sqlx::Error::PoolTimedOut)
            ))),
            "an exhausted pool during a tuple write stays final in this loop"
        );
    }

    #[test]
    fn a_conference_failover_retries_by_class_and_a_conference_timeout_does_not() {
        use achilles_core::error::RetryClass;

        assert!(
            is_retryable_tx_error(&CalendarError::ConferenceInternal {
                message: "failover".to_owned(),
                retry: RetryClass::Retryable,
            }),
            "a failover in the meeting-open check clears on a fresh transaction"
        );
        assert!(
            !is_retryable_tx_error(&CalendarError::ConferenceInternal {
                message: "lock timeout".to_owned(),
                retry: RetryClass::TimedOut,
            }),
            "a timed-out conference check already waited; this loop has no time limit"
        );
        assert!(!is_retryable_tx_error(&CalendarError::ConferenceInternal {
            message: "refused".to_owned(),
            retry: RetryClass::Refused,
        }));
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
        assert!(
            !is_retryable_tx_error(&CalendarError::Contacts(
                achilles_contacts::ContactsError::CommitUnknown(
                    "connection lost during commit".to_owned()
                )
            )),
            "a commit whose outcome is unknown is never rerun by this loop"
        );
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
    async fn a_failover_then_success_returns_ok_after_two_calls() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let result = with_tx_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err::<u32, CalendarError>(db_err("57P01"))
                } else {
                    Ok(7)
                }
            }
        })
        .await;
        assert_eq!(result.unwrap(), 7);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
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
