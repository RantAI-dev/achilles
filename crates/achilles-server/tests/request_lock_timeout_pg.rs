#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL acceptance tests for request lock waits (W3-59): a request blocked on a row another
//! transaction holds answers 503 `unavailable` with `Retry-After: 5` and writes nothing; the
//! session touch skips a locked row; a non-lock database error still answers 500.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`; `scripts/contract.sh` runs it.

#[path = "request_lock_timeout_pg/fixtures.rs"]
mod fixtures;
#[path = "request_lock_timeout_pg/pool_timeout.rs"]
mod pool_timeout;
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
    Captured, Case, PASSWORD, SharedDb, auth_service_for, build_router, execute_case,
    global_snapshot, invite_member, invite_pending_member, make_org, probe_text, session_id_for,
    terminate_lock_waiters,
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

/// Runs `count` copies of one case at the same time, so their lock waits share one 5 s window.
async fn run_concurrently(app: &Router, case: &Case, count: usize) -> Vec<Captured> {
    let mut handles = Vec::new();
    for _ in 0..count {
        let app = app.clone();
        let case = case.clone();
        handles.push(tokio::spawn(async move { execute_case(&app, &case).await }));
    }
    tokio::time::timeout(Duration::from_secs(20), async {
        let mut out = Vec::new();
        for handle in handles {
            out.push(handle.await.expect("concurrent request task"));
        }
        out
    })
    .await
    .expect("concurrent requests answered within 20s")
}

/// The session rows one user owns.
async fn session_count(db: &SharedDb, user_id: Uuid) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT count(*) FROM sessions WHERE user_id = $1")
        .bind(user_id)
        .fetch_one(&db.pool)
        .await
        .expect("session count")
}

/// Starts a blocker transaction on its own connection.
async fn begin_blocker(db: &SharedDb) -> sqlx::pool::PoolConnection<sqlx::Postgres> {
    let mut blocker = db.pool.acquire().await.expect("acquire blocker connection");
    sqlx::raw_sql(AssertSqlSafe("BEGIN".to_owned()))
        .execute(&mut *blocker)
        .await
        .expect("begin blocker");
    blocker
}

async fn end_blocker(blocker: &mut sqlx::pool::PoolConnection<sqlx::Postgres>) {
    sqlx::raw_sql(AssertSqlSafe("COMMIT".to_owned()))
        .execute(&mut **blocker)
        .await
        .expect("end blocker");
}

fn login_case(email: &str) -> Case {
    let mut case = base_case("login attempts", "POST", "/v1/auth/login".to_owned());
    case.body = Some(serde_json::json!({ "email": email, "password": PASSWORD }));
    case.expect_status = 200;
    case
}

#[tokio::test]
async fn login_lock_timeouts_do_not_use_up_the_email_limit() {
    let db = SharedDb::new(32).await;
    let auth_svc = auth_service_for(&db.pool);
    let app: Router = build_router(db.pool.clone(), auth_svc.clone());
    let org = make_org(&db, &auth_svc, "loginlimit").await;
    let (user_id, _cookie) = invite_member(
        &db,
        &auth_svc,
        org.org_id,
        org.owner_id,
        "login-limit-user@acme.test",
        "Login Limit User",
    )
    .await;
    let case = login_case("login-limit-user@acme.test");
    let mut failures: Vec<String> = Vec::new();

    // Ten logins at once: all pass the limiter (EMAIL_LIMIT is 10), verify the right password,
    // then wait on the locked user row at the session insert's foreign-key check.
    let sessions_before = session_count(&db, user_id).await;
    let mut blocker = begin_blocker(&db).await;
    sqlx::query("SELECT id FROM users WHERE id = $1 FOR UPDATE")
        .bind(user_id)
        .execute(&mut *blocker)
        .await
        .expect("lock the user row");
    let captureds = run_concurrently(&app, &case, 10).await;
    for captured in &captureds {
        assert_unavailable(&case, captured, &mut failures);
    }
    end_blocker(&mut blocker).await;
    drop(blocker);

    let sessions_mid = session_count(&db, user_id).await;
    if sessions_mid != sessions_before {
        failures.push(format!(
            "sessions changed while blocked: before {sessions_before}, after {sessions_mid}"
        ));
    }

    // The right password was never counted as a failure, so the email's limit (10) is intact
    // and the next login answers 200, not 429.
    let captured = execute_case(&app, &case).await;
    if captured.status.as_u16() != 200 {
        failures.push(format!(
            "login after blocker: status {} (expected 200), body: {}",
            captured.status, captured.body
        ));
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "login limiter failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[tokio::test]
async fn invite_resend_lock_timeouts_do_not_use_up_the_resend_limit() {
    let db = SharedDb::new(16).await;
    let auth_svc = auth_service_for(&db.pool);
    let app: Router = build_router(db.pool.clone(), auth_svc.clone());
    let org = make_org(&db, &auth_svc, "resendlimit").await;
    let target_id = invite_pending_member(
        &db,
        &auth_svc,
        org.org_id,
        org.owner_id,
        "resend-target@acme.test",
        "Resend Target",
    )
    .await;
    let mut case = base_case(
        "resend invite",
        "POST",
        format!("/v1/admin/users/{target_id}/resend-invite"),
    );
    case.cookie = Some(org.owner_cookie.clone());
    case.expect_status = 204;
    let mut failures: Vec<String> = Vec::new();

    let token_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM auth_tokens \
         WHERE user_id = $1 AND kind = 'invite' AND consumed_at IS NULL",
    )
    .bind(target_id)
    .fetch_one(&db.pool)
    .await
    .expect("pending invite token");

    // Three resends at once (INVITE_RESEND_LIMIT is 3): each waits on the locked invite row at
    // the update that cancels earlier tokens, before the limiter counts it.
    let mut blocker = begin_blocker(&db).await;
    sqlx::query("SELECT id FROM auth_tokens WHERE id = $1 FOR UPDATE")
        .bind(token_id)
        .execute(&mut *blocker)
        .await
        .expect("lock the invite token row");
    let captureds = run_concurrently(&app, &case, 3).await;
    for captured in &captureds {
        assert_unavailable(&case, captured, &mut failures);
    }
    let consumed: bool =
        sqlx::query_scalar("SELECT consumed_at IS NOT NULL FROM auth_tokens WHERE id = $1")
            .bind(token_id)
            .fetch_one(&db.pool)
            .await
            .expect("invite token row");
    if consumed {
        failures.push("blocked resends consumed the pending invite token".to_owned());
    }
    end_blocker(&mut blocker).await;
    drop(blocker);

    // The timed-out resends used none of the limit: three resends now succeed.
    for attempt in 1..=3 {
        let captured = execute_case(&app, &case).await;
        if captured.status.as_u16() != 204 {
            failures.push(format!(
                "resend {attempt} after blocker: status {} (expected 204), body: {}",
                captured.status, captured.body
            ));
        }
    }

    // The fourth in a row is refused, and its rollback leaves the current token unconsumed:
    // four invite token rows in all (the first invite plus three resends), the newest pending.
    let latest_consumed: bool = sqlx::query_scalar(
        "SELECT consumed_at IS NOT NULL FROM auth_tokens \
         WHERE user_id = $1 AND kind = 'invite' ORDER BY id DESC LIMIT 1",
    )
    .bind(target_id)
    .fetch_one(&db.pool)
    .await
    .expect("latest invite token");
    let refused = execute_case(&app, &case).await;
    if refused.status.as_u16() != 429 {
        failures.push(format!(
            "fourth resend: status {} (expected 429), body: {}",
            refused.status, refused.body
        ));
    } else {
        let code = serde_json::from_str::<Value>(&refused.body)
            .ok()
            .and_then(|body| {
                body.get("error")
                    .and_then(|error| error.get("code"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
        if code.as_deref() != Some("rate_limited") {
            failures.push(format!(
                "fourth resend: error.code {code:?} (expected rate_limited), body: {}",
                refused.body
            ));
        }
    }
    let tokens_after_refusal: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM auth_tokens WHERE user_id = $1 AND kind = 'invite'",
    )
    .bind(target_id)
    .fetch_one(&db.pool)
    .await
    .expect("invite token count");
    if tokens_after_refusal != 4 {
        failures.push(format!(
            "invite tokens after refused resend: {tokens_after_refusal} (expected 4)"
        ));
    }
    let latest_after_refusal: bool = sqlx::query_scalar(
        "SELECT consumed_at IS NOT NULL FROM auth_tokens \
         WHERE user_id = $1 AND kind = 'invite' ORDER BY id DESC LIMIT 1",
    )
    .bind(target_id)
    .fetch_one(&db.pool)
    .await
    .expect("latest invite token after refusal");
    if latest_after_refusal || latest_consumed {
        failures.push("the refused resend consumed the current invite token".to_owned());
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "invite resend limiter failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[tokio::test]
async fn a_login_that_fails_after_the_session_insert_writes_no_session() {
    let db = SharedDb::new(8).await;
    let auth_svc = auth_service_for(&db.pool);
    let app: Router = build_router(db.pool.clone(), auth_svc.clone());
    let org = make_org(&db, &auth_svc, "loginatomic").await;
    let (user_id, _cookie) = invite_member(
        &db,
        &auth_svc,
        org.org_id,
        org.owner_id,
        "login-atomic-user@acme.test",
        "Atomic User",
    )
    .await;
    let case = login_case("login-atomic-user@acme.test");
    let mut failures: Vec<String> = Vec::new();

    // `load_me` reads `organizations.name`; no earlier login step does, and the session insert's
    // foreign-key check needs only the organization id. Renaming the column fails the profile
    // read after the session insert ran inside the same transaction.
    let sessions_before = session_count(&db, user_id).await;
    sqlx::query("ALTER TABLE organizations RENAME COLUMN name TO name_gone_for_test")
        .execute(&db.pool)
        .await
        .expect("rename the organization name column");
    let captured = execute_case(&app, &case).await;
    if captured.status.as_u16() != 500 {
        failures.push(format!(
            "login with the profile read broken: status {} (expected 500), body: {}",
            captured.status, captured.body
        ));
    }
    let sessions_mid = session_count(&db, user_id).await;
    if sessions_mid != sessions_before {
        failures.push(format!(
            "session row stayed behind a failed login: before {sessions_before}, after {sessions_mid}"
        ));
    }
    sqlx::query("ALTER TABLE organizations RENAME COLUMN name_gone_for_test TO name")
        .execute(&db.pool)
        .await
        .expect("restore the organization name column");
    let captured = execute_case(&app, &case).await;
    if captured.status.as_u16() != 200 {
        failures.push(format!(
            "login after restoring the column: status {} (expected 200), body: {}",
            captured.status, captured.body
        ));
    }

    db.finish().await;
    assert!(
        failures.is_empty(),
        "login atomicity failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}
