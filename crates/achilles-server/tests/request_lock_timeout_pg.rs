#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL acceptance tests for request lock waits (W3-59): a request blocked on a row another
//! transaction holds answers 503 `unavailable` with `Retry-After: 5` and writes nothing; the
//! session touch skips a locked row; a non-lock database error still answers 500.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`; `scripts/contract.sh` runs it.

#[path = "request_lock_timeout_pg/fixtures.rs"]
mod fixtures;
#[path = "request_lock_timeout_pg/support.rs"]
mod support;

use std::time::Duration;

use axum::Router;
use serde_json::Value;
use sqlx::AssertSqlSafe;
use tokio::sync::oneshot;
use uuid::Uuid;

use fixtures::{base_case, build_cases, insert_notification};
use support::{
    Captured, Case, SharedDb, auth_service_for, build_router, execute_case, global_snapshot,
    invite_member, make_org, probe_text, session_id_for, terminate_lock_waiters,
};

/// The internal strings a lock-timeout answer must never show a client.
const FORBIDDEN_BODY_TEXT: [&str; 3] = ["lock", "canceling", "SQL"];

/// Checks one 503 answer: status, `Retry-After`, the error envelope and the absence of internal text.
fn assert_unavailable(case: &Case, captured: &Captured, failures: &mut Vec<String>) {
    let name = case.name;
    if captured.status.as_u16() != 503 {
        failures.push(format!(
            "{name}: status {} (expected 503), body: {}",
            captured.status, captured.body
        ));
        return;
    }
    if captured.retry_after.as_deref() != Some("5") {
        failures.push(format!(
            "{name}: Retry-After {:?} (expected \"5\")",
            captured.retry_after
        ));
    }
    match serde_json::from_str::<Value>(&captured.body) {
        Ok(body) => {
            let Some(error) = body.get("error") else {
                failures.push(format!(
                    "{name}: no error object in body: {}",
                    captured.body
                ));
                return;
            };
            if error.get("code").and_then(Value::as_str) != Some("unavailable") {
                failures.push(format!("{name}: error.code is not unavailable: {error}"));
            }
            if error.get("message").and_then(Value::as_str).is_none() {
                failures.push(format!("{name}: error.message missing: {error}"));
            }
            match error.get("requestId").and_then(Value::as_str) {
                Some(request_id) if !request_id.is_empty() => {
                    if captured.request_id.as_deref() != Some(request_id) {
                        failures.push(format!(
                            "{name}: requestId {request_id:?} differs from X-Request-Id header {:?}",
                            captured.request_id
                        ));
                    }
                }
                _ => failures.push(format!("{name}: error.requestId missing: {error}")),
            }
        }
        Err(err) => failures.push(format!(
            "{name}: body is not JSON ({err}): {}",
            captured.body
        )),
    }
    for forbidden in FORBIDDEN_BODY_TEXT {
        if captured.body.contains(forbidden) {
            failures.push(format!(
                "{name}: body contains internal text {forbidden:?}: {}",
                captured.body
            ));
        }
    }
}

async fn case_probes(db: &SharedDb, case: &Case) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (label, sql) in &case.probes {
        out.push((
            format!("{}: {label}", case.name),
            probe_text(&db.pool, sql).await,
        ));
    }
    out
}

#[tokio::test]
async fn blocked_requests_answer_503_unavailable_and_write_nothing() {
    let db = SharedDb::new(32).await;
    let auth_svc = auth_service_for(&db.pool);
    let app: Router = build_router(db.pool.clone(), auth_svc.clone());
    let cases = build_cases(&db, &auth_svc, &app).await;

    // Fresh sessions keep the authenticate touch out of the throttle window, so no request waits
    // on its session row instead of its own target row.
    sqlx::query("UPDATE sessions SET last_seen_at = now()")
        .execute(&db.pool)
        .await
        .expect("refresh sessions");

    let mut failures: Vec<String> = Vec::new();
    let before_global = global_snapshot(&db.pool).await;
    let mut before_probes: Vec<(String, String)> = Vec::new();
    for case in &cases {
        before_probes.extend(case_probes(&db, case).await);
    }

    // One blocker transaction on its own connection holds every case's first lock until all
    // requests have answered; no sleep orders these steps.
    let mut blocker = db.pool.acquire().await.expect("acquire blocker connection");
    sqlx::raw_sql(AssertSqlSafe("BEGIN".to_owned()))
        .execute(&mut *blocker)
        .await
        .expect("begin blocker");
    for case in &cases {
        for lock in &case.locks {
            sqlx::raw_sql(AssertSqlSafe(lock.clone()))
                .execute(&mut *blocker)
                .await
                .unwrap_or_else(|err| panic!("blocker lock for {} failed: {err}", case.name));
        }
    }

    let mut handles = Vec::new();
    let mut receivers = Vec::new();
    for case in &cases {
        let (tx, rx) = oneshot::channel::<Captured>();
        receivers.push(rx);
        let app = app.clone();
        let case = case.clone();
        handles.push(tokio::spawn(async move {
            let captured = execute_case(&app, &case).await;
            let _ = tx.send(captured);
        }));
    }

    // One 20 s limit covers every path. The loop takes the answers in order; a path it did not
    // reach is read with `try_recv`, and a path that never answered fails by name.
    let mut answers: Vec<Option<Captured>> = (0..cases.len()).map(|_| None).collect();
    let _limit = tokio::time::timeout(Duration::from_secs(20), async {
        for (slot, rx) in answers.iter_mut().zip(receivers.iter_mut()) {
            if let Ok(captured) = rx.await {
                *slot = Some(captured);
            }
        }
    })
    .await;
    for ((case, slot), (rx, handle)) in cases
        .iter()
        .zip(answers.iter_mut())
        .zip(receivers.iter_mut().zip(&handles))
    {
        if slot.is_none() {
            *slot = rx.try_recv().ok();
        }
        if slot.is_none() {
            failures.push(format!("{}: no answer within 20s while blocked", case.name));
            handle.abort();
        }
    }
    if answers.iter().any(Option::is_none) {
        terminate_lock_waiters(&db.pool).await;
    }

    sqlx::raw_sql(AssertSqlSafe("COMMIT".to_owned()))
        .execute(&mut *blocker)
        .await
        .expect("end blocker");
    drop(blocker);

    for (case, captured) in cases.iter().zip(answers.iter()) {
        if let Some(captured) = captured {
            assert_unavailable(case, captured, &mut failures);
        }
    }

    let after_global = global_snapshot(&db.pool).await;
    if after_global != before_global {
        failures.push(format!(
            "global counts changed while blocked: before {before_global:?}, after {after_global:?}"
        ));
    }
    let mut after_probes: Vec<(String, String)> = Vec::new();
    for case in &cases {
        after_probes.extend(case_probes(&db, case).await);
    }
    if after_probes != before_probes {
        failures.push(format!(
            "target rows changed while blocked: before {before_probes:?}, after {after_probes:?}"
        ));
    }

    // With the blocker gone, the same requests succeed with their normal statuses.
    for case in &cases {
        let captured = execute_case(&app, case).await;
        if captured.status.as_u16() != case.expect_status {
            failures.push(format!(
                "{}: after blocker status {} (expected {}), body: {}",
                case.name, captured.status, case.expect_status, captured.body
            ));
        }
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "lock-timeout failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// `(last_seen_at, xmax, ctid)` of one session row, as text.
async fn session_row(db: &SharedDb, session_id: Uuid) -> (String, String, String) {
    sqlx::query_as::<_, (String, String, String)>(
        "SELECT to_char(last_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                xmax::text, ctid::text \
         FROM sessions WHERE id = $1",
    )
    .bind(session_id)
    .fetch_one(&db.pool)
    .await
    .expect("session row")
}

fn me_case(cookie: &str) -> Case {
    let mut case = base_case("authenticated GET /me", "GET", "/v1/auth/me".to_owned());
    case.cookie = Some(cookie.to_owned());
    case
}

#[tokio::test]
async fn session_touch_skips_a_locked_row_and_throttles_fresh_rows() {
    let db = SharedDb::new(8).await;
    let auth_svc = auth_service_for(&db.pool);
    let app: Router = build_router(db.pool.clone(), auth_svc.clone());
    let org = make_org(&db, &auth_svc, "sessiontouch").await;
    let (user_id, cookie) = invite_member(
        &db,
        &auth_svc,
        org.org_id,
        org.owner_id,
        "touch-user@acme.test",
        "Touch User",
    )
    .await;
    let session_id = session_id_for(&db, org.org_id, user_id).await;
    let mut failures: Vec<String> = Vec::new();
    let case = me_case(&cookie);

    // A locked session row must not fail or delay authentication. The row is aged past the
    // 60 s throttle, so the touch would write it.
    sqlx::query("UPDATE sessions SET last_seen_at = now() - interval '120 seconds' WHERE id = $1")
        .bind(session_id)
        .execute(&db.pool)
        .await
        .expect("age the session");
    let mut blocker = db.pool.acquire().await.expect("acquire blocker connection");
    sqlx::raw_sql(AssertSqlSafe("BEGIN".to_owned()))
        .execute(&mut *blocker)
        .await
        .expect("begin blocker");
    sqlx::query("SELECT id FROM sessions WHERE id = $1 FOR UPDATE")
        .bind(session_id)
        .execute(&mut *blocker)
        .await
        .expect("lock the session row");
    match tokio::time::timeout(Duration::from_secs(2), execute_case(&app, &case)).await {
        Ok(captured) if captured.status.as_u16() == 200 => {}
        Ok(captured) => failures.push(format!(
            "locked session: status {} (expected 200), body: {}",
            captured.status, captured.body
        )),
        Err(_elapsed) => {
            failures.push("locked session: authenticated GET did not answer within 2s".to_owned());
            terminate_lock_waiters(&db.pool).await;
        }
    }
    sqlx::raw_sql(AssertSqlSafe("COMMIT".to_owned()))
        .execute(&mut *blocker)
        .await
        .expect("end blocker");
    drop(blocker);

    // A just-touched session row is left untouched: same xmax and ctid.
    sqlx::query("UPDATE sessions SET last_seen_at = now() WHERE id = $1")
        .bind(session_id)
        .execute(&db.pool)
        .await
        .expect("refresh the session");
    let (_, xmax_before, ctid_before) = session_row(&db, session_id).await;
    let captured = execute_case(&app, &case).await;
    if captured.status.as_u16() != 200 {
        failures.push(format!(
            "fresh session: status {} (expected 200), body: {}",
            captured.status, captured.body
        ));
    }
    let (_, xmax_after, ctid_after) = session_row(&db, session_id).await;
    if (xmax_before.as_str(), ctid_before.as_str()) != (xmax_after.as_str(), ctid_after.as_str()) {
        failures.push(format!(
            "fresh session: row changed by the touch (xmax {xmax_before} -> {xmax_after}, ctid {ctid_before} -> {ctid_after})"
        ));
    }

    // An aged, unlocked session row has its idle clock moved forward.
    sqlx::query("UPDATE sessions SET last_seen_at = now() - interval '120 seconds' WHERE id = $1")
        .bind(session_id)
        .execute(&db.pool)
        .await
        .expect("age the session again");
    let (seen_before, _, _) = session_row(&db, session_id).await;
    let captured = execute_case(&app, &case).await;
    if captured.status.as_u16() != 200 {
        failures.push(format!(
            "aged session: status {} (expected 200), body: {}",
            captured.status, captured.body
        ));
    }
    let (seen_after, _, _) = session_row(&db, session_id).await;
    if seen_after <= seen_before {
        failures.push(format!(
            "aged session: last_seen_at did not move forward ({seen_before} -> {seen_after})"
        ));
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "session-touch failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[tokio::test]
async fn non_lock_database_error_answers_500_internal_without_internal_text() {
    let db = SharedDb::new(8).await;
    let auth_svc = auth_service_for(&db.pool);
    let app: Router = build_router(db.pool.clone(), auth_svc.clone());
    let org = make_org(&db, &auth_svc, "db500").await;
    let (user_id, cookie) = invite_member(
        &db,
        &auth_svc,
        org.org_id,
        org.owner_id,
        "db500-user@acme.test",
        "Error User",
    )
    .await;
    let notification_id = insert_notification(&db, org.org_id, user_id).await;
    // A missing table makes the next statement fail with SQLSTATE 42P01, which is no lock timeout.
    sqlx::query("ALTER TABLE notifications RENAME TO notifications_gone_for_test")
        .execute(&db.pool)
        .await
        .expect("rename the notifications table");

    let mut case = base_case(
        "mark notification read (missing table)",
        "POST",
        format!("/v1/notifications/{notification_id}/read"),
    );
    case.cookie = Some(cookie);
    let captured = execute_case(&app, &case).await;

    let mut failures: Vec<String> = Vec::new();
    if captured.status.as_u16() != 500 {
        failures.push(format!(
            "status {} (expected 500), body: {}",
            captured.status, captured.body
        ));
    }
    match serde_json::from_str::<Value>(&captured.body) {
        Ok(body) => {
            if let Some(error) = body.get("error") {
                if error.get("code").and_then(Value::as_str) != Some("internal") {
                    failures.push(format!("error.code is not internal: {error}"));
                }
                if error.get("requestId").and_then(Value::as_str).is_none() {
                    failures.push(format!("error.requestId missing: {error}"));
                }
            } else {
                failures.push(format!("no error object in body: {}", captured.body));
            }
        }
        Err(err) => failures.push(format!("body is not JSON ({err}): {}", captured.body)),
    }
    for forbidden in ["relation", "does not exist", "SQL", "canceling"] {
        if captured.body.contains(forbidden) {
            failures.push(format!(
                "body contains internal text {forbidden:?}: {}",
                captured.body
            ));
        }
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "non-lock error failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}
