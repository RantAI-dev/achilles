//! Real failovers in the middle of calendar writes: a backend ended by a
//! one-shot trigger (`pg_terminate_backend`) during an event save is retried
//! by the save loop, and during an occurrence conference store it still
//! yields exactly one meeting and one cleanup job.

use super::*;

/// Arms a one-shot trigger that ends the caller's backend when an
/// `calendar_events` insert runs, so the statement under test fails on a dead
/// connection for real. The guard is a sequence: its increment is not rolled
/// back with the dying transaction, so the retry runs clean.
async fn arm_event_insert_kill(pool: &PgPool, slug: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE SEQUENCE kill_seq_{slug};
         CREATE FUNCTION kill_once_{slug}() RETURNS trigger AS $fn$
         BEGIN
             IF nextval('kill_seq_{slug}') = 1 THEN
                 PERFORM pg_terminate_backend(pg_backend_pid(), 5000);
             END IF;
             RETURN NEW;
         END $fn$ LANGUAGE plpgsql;
         CREATE TRIGGER kill_{slug} AFTER INSERT ON calendar_events \
         FOR EACH ROW EXECUTE FUNCTION kill_once_{slug}()"
    )))
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_save_whose_connection_is_terminated_mid_insert_retries_and_saves_once() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    arm_event_insert_kill(&db.pool, "savekill").await;

    let saved = w
        .calendar
        .create(
            &w.host,
            timed(
                "Save kill",
                None,
                None,
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        )
        .await
        .unwrap();

    let events: i64 = sqlx::query_scalar("SELECT count(*) FROM calendar_events WHERE org_id = $1")
        .bind(w.org)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        events, 1,
        "the retried save wrote the event exactly once (id {})",
        saved.id
    );
    db.finish().await;
}

#[tokio::test]
async fn a_failed_occurrence_store_then_success_gives_one_meeting_and_one_cleanup_job() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "occstorekill", &[&w.attendee]).await;
    let master = w
        .calendar
        .create(
            &w.host,
            daily_series(Some("team"), Some(team), &[w.attendee.user_id]),
        )
        .await
        .unwrap();
    arm_event_insert_kill(&db.pool, "occstorekill").await;

    let occurrence = w
        .calendar
        .add_occurrence_conference(&w.host, master.id, Some(KEY1))
        .await
        .unwrap();
    let meeting_id = meeting_id_of(&occurrence.conference).expect("own meeting linked");

    let meetings: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(w.org)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        meetings, 1,
        "the failed store and its retry provisioned exactly one meeting"
    );
    let cleanup_jobs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND dedupe_key = $3",
    )
    .bind(w.org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(achilles_core::meetings::not_stored_dedupe_key(meeting_id))
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        cleanup_jobs, 1,
        "the provision scheduled exactly one not-stored cleanup job"
    );
    db.finish().await;
}

/// Holds an `ACCESS EXCLUSIVE` lock on `table` for 6 s from a pooled
/// connection, signalling once the lock is taken. A statement that then waits
/// on the table meets the 5 s `lock_timeout` of `begin_request` first.
async fn hold_table_lock(pool: &PgPool, table: &'static str) -> tokio::task::JoinHandle<()> {
    let pool = pool.clone();
    let (ack_tx, ack_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let mut tx = pool.begin().await.unwrap();
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE"
        )))
        .execute(&mut *tx)
        .await
        .unwrap();
        let _ = ack_tx.send(());
        tokio::time::sleep(Duration::from_secs(6)).await;
        drop(tx);
    });
    ack_rx.await.unwrap();
    handle
}

/// The one-wait answer: 503 `unavailable` with `Retry-After: 5` after about
/// one 5 s lock wait, and no second attempt's wait on top of it.
fn assert_one_lock_wait_503(err: achilles_calendar::CalendarError, elapsed: Duration) {
    let api = <achilles_core::error::ApiError as From<achilles_calendar::CalendarError>>::from(err);
    assert_eq!(
        api.code(),
        achilles_core::error_codes::ErrorCode::Unavailable,
        "a lock timeout wrapped in a storage error answers 503, not 500"
    );
    assert_eq!(api.retry_after(), Some(5));
    assert!(
        elapsed >= Duration::from_millis(4500) && elapsed < Duration::from_secs(7),
        "exactly one lock wait of about 5 s, got {elapsed:?}"
    );
}

#[tokio::test]
async fn a_lock_timeout_in_the_create_audit_write_stops_after_one_wait_and_saves_nothing() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let holder = hold_table_lock(&db.pool, "audit_logs").await;

    let started = std::time::Instant::now();
    let result = w
        .calendar
        .create(
            &w.host,
            timed(
                "Audit lock",
                None,
                None,
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        )
        .await;
    let elapsed = started.elapsed();
    assert_one_lock_wait_503(result.unwrap_err(), elapsed);

    let events: i64 = sqlx::query_scalar("SELECT count(*) FROM calendar_events WHERE org_id = $1")
        .bind(w.org)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(events, 0, "the timed-out create saved nothing");
    holder.await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_lock_timeout_in_the_update_audit_write_stops_after_one_wait_and_changes_nothing() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let event = w
        .calendar
        .create(
            &w.host,
            timed(
                "Before",
                None,
                None,
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        )
        .await
        .unwrap();
    let holder = hold_table_lock(&db.pool, "audit_logs").await;

    let started = std::time::Instant::now();
    let result = w
        .calendar
        .update(
            &w.host,
            event.id,
            UpdateEvent {
                title: Some(Some("After".to_owned())),
                ..Default::default()
            },
        )
        .await;
    let elapsed = started.elapsed();
    assert_one_lock_wait_503(result.unwrap_err(), elapsed);

    let title: String = sqlx::query_scalar("SELECT title FROM calendar_events WHERE id = $1")
        .bind(event.id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(title, "Before", "the timed-out update changed nothing");
    holder.await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_lock_timeout_in_the_cancel_audit_write_stops_after_one_wait_and_cancels_nothing() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let event = w
        .calendar
        .create(
            &w.host,
            timed(
                "Keep",
                None,
                None,
                &[w.attendee.user_id],
                SERIES_START,
                None,
            ),
        )
        .await
        .unwrap();
    let holder = hold_table_lock(&db.pool, "audit_logs").await;

    let started = std::time::Instant::now();
    let result = w.calendar.cancel(&w.host, event.id).await;
    let elapsed = started.elapsed();
    assert_one_lock_wait_503(result.unwrap_err(), elapsed);

    let cancelled: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM calendar_events WHERE id = $1 AND cancelled_at IS NOT NULL",
    )
    .bind(event.id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(cancelled, 0, "the timed-out cancel cancelled nothing");
    holder.await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_lock_timeout_in_the_provision_tuple_write_stops_after_one_wait_and_stores_nothing() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "occ-tuples", &[&w.attendee]).await;
    let master = w
        .calendar
        .create(
            &w.host,
            daily_series(Some("team"), Some(team), &[w.attendee.user_id]),
        )
        .await
        .unwrap();
    let holder = hold_table_lock(&db.pool, "permission_tuples").await;

    let started = std::time::Instant::now();
    let result = w
        .calendar
        .add_occurrence_conference(&w.host, master.id, Some(KEY1))
        .await;
    let elapsed = started.elapsed();
    assert_one_lock_wait_503(result.unwrap_err(), elapsed);

    let meetings: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(w.org)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        meetings, 0,
        "the timed-out provision stored no meeting and no occurrence"
    );
    holder.await.unwrap();
    db.finish().await;
}

/// An open check that, on its first call, ends every other backend of this
/// test's database and then delegates, so the check's own SELECT fails on the
/// dead connection for real.
struct TerminatingOpenCheck {
    admin_pool: PgPool,
    inner: PgMeetingOpenCheck,
    fired: std::sync::atomic::AtomicBool,
}

impl achilles_core::meetings::MeetingOpenCheck<PgConnection> for TerminatingOpenCheck {
    fn is_open<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> achilles_core::meetings::BoxFuture<
        'a,
        Result<bool, achilles_core::meetings::ConferenceError>,
    > {
        Box::pin(async move {
            if !self.fired.swap(true, Ordering::SeqCst) {
                let mut admin = self.admin_pool.acquire().await.map_err(|err| {
                    achilles_core::meetings::ConferenceError::Internal {
                        message: err.to_string(),
                        retry: achilles_db::retry_class(&err),
                    }
                })?;
                let terminated: Vec<bool> = sqlx::query_scalar(
                    "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity \
                     WHERE datname = current_database() AND pid <> pg_backend_pid() \
                       AND backend_type = 'client backend'",
                )
                .fetch_all(&mut *admin)
                .await
                .map_err(|err| {
                    achilles_core::meetings::ConferenceError::Internal {
                        message: err.to_string(),
                        retry: achilles_db::retry_class(&err),
                    }
                })?;
                assert!(
                    !terminated.is_empty() && terminated.iter().all(|ended| *ended),
                    "every other backend of this database was terminated: {terminated:?}"
                );
            }
            self.inner.is_open(conn, org_id, meeting_id).await
        })
    }
}

#[tokio::test]
async fn a_connection_cut_during_the_meeting_open_check_retries_and_stores_one_meeting() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "opencut", &[&w.attendee]).await;
    let master = w
        .calendar
        .create(
            &w.host,
            daily_series(Some("team"), Some(team), &[w.attendee.user_id]),
        )
        .await
        .unwrap();
    let calendar = EventService::new(w.pool.clone())
        .with_conference(real_provisioner(&w.pool))
        .with_meeting_open_check(Arc::new(TerminatingOpenCheck {
            admin_pool: w.pool.clone(),
            inner: PgMeetingOpenCheck::new(),
            fired: std::sync::atomic::AtomicBool::new(false),
        }));

    let occurrence = calendar
        .add_occurrence_conference(&w.host, master.id, Some(KEY1))
        .await
        .unwrap();
    let meeting_id = meeting_id_of(&occurrence.conference).expect("own meeting linked");

    let meetings: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(w.org)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        meetings, 1,
        "the cut check and its retry left exactly one meeting, none open beyond it"
    );
    let cleanup_jobs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND dedupe_key = $3",
    )
    .bind(w.org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(achilles_core::meetings::not_stored_dedupe_key(meeting_id))
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        cleanup_jobs, 1,
        "exactly one not-stored cleanup job was scheduled"
    );
    db.finish().await;
}

/// Arms a one-shot trigger that ends the caller's backend when a meeting
/// tuple is inserted, so the roster tuple write fails on a dead connection.
/// The sequence guard survives the dying transaction's rollback.
async fn arm_meeting_tuple_insert_kill(pool: &PgPool, slug: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE SEQUENCE kill_seq_{slug};
         CREATE FUNCTION kill_once_{slug}() RETURNS trigger AS $fn$
         BEGIN
             IF nextval('kill_seq_{slug}') = 1 THEN
                 PERFORM pg_terminate_backend(pg_backend_pid(), 5000);
             END IF;
             RETURN NEW;
         END $fn$ LANGUAGE plpgsql;
         CREATE TRIGGER kill_{slug} AFTER INSERT ON permission_tuples \
         FOR EACH ROW WHEN (NEW.object_type = 'meeting') \
         EXECUTE FUNCTION kill_once_{slug}()"
    )))
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_connection_cut_at_the_roster_tuple_insert_retries_and_links_one_meeting() {
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "tuplecut", &[&w.attendee]).await;
    let master = w
        .calendar
        .create(
            &w.host,
            daily_series(Some("team"), Some(team), &[w.attendee.user_id]),
        )
        .await
        .unwrap();
    arm_meeting_tuple_insert_kill(&db.pool, "tuplecut").await;

    let occurrence = w
        .calendar
        .add_occurrence_conference(&w.host, master.id, Some(KEY1))
        .await
        .unwrap();
    let meeting_id = meeting_id_of(&occurrence.conference).expect("own meeting linked");

    let meetings: i64 = sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1")
        .bind(w.org)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        meetings, 1,
        "the cut tuple write and its retry left exactly one meeting"
    );
    let cleanup_jobs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 AND dedupe_key = $3",
    )
    .bind(w.org)
    .bind(KIND_CALENDAR_NOTICE)
    .bind(achilles_core::meetings::not_stored_dedupe_key(meeting_id))
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(
        cleanup_jobs, 1,
        "exactly one not-stored cleanup job was scheduled"
    );
    db.finish().await;
}

/// A provisioner whose first reply is lost after its commit landed: the
/// meeting and its cleanup job stand committed, the caller sees a retryable
/// failure. A racing edit then stores the occurrence under another id.
struct LostReplyProvisioner {
    inner: Arc<dyn achilles_core::meetings::ConferenceProvisioner>,
    race: EventService,
    host: achilles_contacts::Caller,
    master_id: Uuid,
    fired: std::sync::atomic::AtomicBool,
}

impl achilles_core::meetings::ConferenceProvisioner for LostReplyProvisioner {
    fn provision<'a>(
        &'a self,
        request: achilles_core::meetings::ProvisionConferenceRequest,
    ) -> achilles_core::meetings::BoxFuture<
        'a,
        Result<achilles_core::meetings::ConferenceLink, achilles_core::meetings::ConferenceError>,
    > {
        Box::pin(async move {
            let link = self.inner.provision(request).await?;
            if !self.fired.swap(true, Ordering::SeqCst) {
                self.race
                    .add_occurrence_conference(&self.host, self.master_id, Some(KEY1))
                    .await
                    .map_err(|err| achilles_core::meetings::ConferenceError::Internal {
                        message: err.to_string(),
                        retry: achilles_core::error::RetryClass::Refused,
                    })?;
                return Err(achilles_core::meetings::ConferenceError::Internal {
                    message: "connection closed during commit".to_owned(),
                    retry: achilles_core::error::RetryClass::Retryable,
                });
            }
            Ok(link)
        })
    }

    fn deliver<'a>(
        &'a self,
        org_id: Uuid,
        notice: achilles_core::meetings::CalendarNotice,
    ) -> achilles_core::meetings::BoxFuture<'a, Result<(), achilles_core::meetings::ConferenceError>>
    {
        self.inner.deliver(org_id, notice)
    }

    fn cancel<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> achilles_core::meetings::BoxFuture<'a, Result<(), achilles_core::meetings::ConferenceError>>
    {
        self.inner.cancel(org_id, meeting_id)
    }

    fn event_cancelled<'a>(
        &'a self,
        org_id: Uuid,
        meeting_id: Uuid,
    ) -> achilles_core::meetings::BoxFuture<'a, Result<(), achilles_core::meetings::ConferenceError>>
    {
        self.inner.event_cancelled(org_id, meeting_id)
    }
}

#[tokio::test]
async fn a_lost_provision_reply_raced_by_another_edit_leaves_one_open_linked_meeting_after_cleanup()
{
    let db = TestDb::new().await;
    let w = world(&db.pool).await;
    let team = make_team(&w, "lostreply", &[&w.attendee]).await;
    let master = w
        .calendar
        .create(
            &w.host,
            daily_series(Some("team"), Some(team), &[w.attendee.user_id]),
        )
        .await
        .unwrap();
    let race = EventService::new(w.pool.clone())
        .with_conference(real_provisioner(&w.pool))
        .with_meeting_open_check(Arc::new(PgMeetingOpenCheck::new()));
    let calendar = EventService::new(w.pool.clone())
        .with_conference(Arc::new(LostReplyProvisioner {
            inner: real_provisioner(&w.pool),
            race,
            host: w.host.clone(),
            master_id: master.id,
            fired: std::sync::atomic::AtomicBool::new(false),
        }))
        .with_meeting_open_check(Arc::new(PgMeetingOpenCheck::new()));

    let occurrence = calendar
        .add_occurrence_conference(&w.host, master.id, Some(KEY1))
        .await
        .unwrap();
    let linked = meeting_id_of(&occurrence.conference).expect("own meeting linked");
    let both: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM meetings WHERE org_id = $1 ORDER BY id")
            .bind(w.org)
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(
        both.len(),
        2,
        "the lost reply left its meeting beside the linked one"
    );
    let orphan = *both.iter().find(|id| **id != linked).unwrap();

    // The cleanup job is scheduled a minute out; make it due, as time passing would.
    sqlx::query("UPDATE scheduled_jobs SET run_at = now() - interval '1 second' WHERE org_id = $1 AND dedupe_key = $2")
        .bind(w.org)
        .bind(achilles_core::meetings::not_stored_dedupe_key(orphan))
        .execute(&db.pool)
        .await
        .unwrap();
    run_notice_jobs(&w.pool, w.org).await;

    assert_eq!(
        meeting_row(&db.pool, orphan).await.status,
        "ended",
        "the cleanup job ended the orphaned meeting"
    );
    assert_ne!(
        meeting_row(&db.pool, linked).await.status,
        "ended",
        "the linked meeting stays open"
    );
    let open: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meetings WHERE org_id = $1 AND status <> 'ended'")
            .bind(w.org)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(open, 1, "exactly one open meeting remains: the linked one");
    db.finish().await;
}
