//! The server binary with the `rust` recorder chosen: it offers recording with the Egress switch
//! off, starts and stops one, and with the setting back on `egress` still stops it.

use super::*;

/// 32 made-up bytes in base64.
const LOG_KEY: &str = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=";

/// The binary of `spawn_server` with the recorder setting, and the Egress switch off.
fn spawn_with_recorder(db_url: &str, port: u16, s3_port: u16, backend: &str) -> Child {
    Command::new(BIN)
        .env_clear()
        .env("DATABASE_URL", db_url)
        .env("ACHILLES_HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("ACHILLES_ENV", "test")
        .env("ACHILLES_WEB_ORIGIN", WEB_ORIGIN)
        .env("ACHILLES_COOKIE_SECURE", "false")
        .env("ACHILLES_SHUTDOWN_TIMEOUT_MS", "5000")
        .env("ACHILLES_MEDIA_PLANE", "noop")
        .env("ACHILLES_LIVEKIT_API_KEY", LIVEKIT_API_KEY)
        .env("ACHILLES_LIVEKIT_API_SECRET", LIVEKIT_API_SECRET)
        .env(
            "ACHILLES_S3_ENDPOINT",
            format!("http://127.0.0.1:{s3_port}"),
        )
        .env("ACHILLES_S3_BUCKET", "achilles-test")
        .env("ACHILLES_S3_ACCESS_KEY_ID", "test-key")
        .env("ACHILLES_S3_SECRET_ACCESS_KEY", "test-secret")
        .env("ACHILLES_RECORDING_BACKEND", backend)
        .env("ACHILLES_RECORDING_LOG_KEY", LOG_KEY)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap()
}

async fn ready_server(db_url: &str, s3_port: u16, backend: &str) -> (ChildGuard, u16) {
    let port = free_port();
    let guard = ChildGuard(Some(spawn_with_recorder(db_url, port, s3_port, backend)));
    let guard = tokio::task::spawn_blocking(move || {
        let mut guard = guard;
        wait_until_ready(guard.child_mut(), port);
        guard
    })
    .await
    .unwrap();
    (guard, port)
}

fn post(path: &str, cookie: &str) -> String {
    format!(
        "POST {path} HTTP/1.1\r\nHost: localhost\r\nOrigin: {WEB_ORIGIN}\r\nCookie: {cookie}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
}

async fn answer(port: u16, request: String) -> Value {
    let response = http_exchange(port, request).await;
    assert_eq!(response.status, 200, "{}", response.body);
    serde_json::from_str(&response.body).unwrap()
}

async fn get(port: u16, path: &str, cookie: &str) -> Value {
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: localhost\r\nCookie: {cookie}\r\nConnection: close\r\n\r\n"
    );
    answer(port, request).await
}

async fn capabilities(port: u16, cookie: &str) -> Value {
    get(port, "/v1/auth/me", cookie).await["capabilities"].clone()
}

/// `isDeviceHoldRequired` on the meeting and on a join.
async fn hold_in_answers(port: u16, meeting: &str, cookie: &str) -> [Value; 2] {
    let detail = get(port, meeting, cookie).await;
    let joined = answer(port, post(&format!("{meeting}/join"), cookie)).await;
    [detail, joined].map(|m| m["isDeviceHoldRequired"].clone())
}

#[tokio::test]
async fn binary_starts_with_the_rust_recorder_and_stops_it_after_the_setting_goes_back() {
    let db = TestDb::new().await;
    let auth_svc = test_auth_service(db.pool.clone());
    let (_, _, meeting_id, _, _, cookie) = setup_org_host_and_meeting(&db.pool, &auth_svc).await;
    let (s3_port, s3_stop, _requests) = spawn_empty_s3_server().await;
    let db_url = db.url();
    let meeting = format!("/v1/meetings/{meeting_id}");
    let recordings = format!("{meeting}/recordings");
    let offers_recording = json!("meetings.recording");

    let (mut guard, port) = ready_server(&db_url, s3_port, "rust").await;
    let caps = capabilities(port, &cookie).await;
    assert!(
        caps.as_array().unwrap().contains(&offers_recording),
        "{caps}"
    );
    // Nothing is recorded yet, but it can begin while somebody is cut off.
    let held = [json!(true), json!(true)];
    assert_eq!(hold_in_answers(port, &meeting, &cookie).await, held);

    let started = http_exchange(port, post(&recordings, &cookie)).await;
    assert_eq!(started.status, 201, "{}", started.body);
    let started: Value = serde_json::from_str(&started.body).unwrap();
    assert_eq!(started["status"], "starting");
    let id = started["id"].as_str().unwrap().to_owned();
    let stop = format!("{recordings}/{id}/stop");
    let backend: String =
        sqlx::query_scalar("SELECT recorder_backend FROM meeting_recordings WHERE id = $1")
            .bind(Uuid::parse_str(&id).unwrap())
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(backend, "rust");
    let mut child = guard.take();
    assert_eq!(
        sigterm_and_wait(&mut child, Duration::from_secs(5)).code(),
        Some(0)
    );

    // Back to `egress`, with its switch off: nothing new starts, the running one still stops.
    let (mut guard, port) = ready_server(&db_url, s3_port, "egress").await;
    let caps = capabilities(port, &cookie).await;
    assert!(
        !caps.as_array().unwrap().contains(&offers_recording),
        "{caps}"
    );
    assert_eq!(hold_in_answers(port, &meeting, &cookie).await, held);
    let refused = http_exchange(port, post(&recordings, &cookie)).await;
    assert_eq!(refused.status, 503, "{}", refused.body);
    let stopped = http_exchange(port, post(&stop, &cookie)).await;
    assert_eq!(stopped.status, 200, "{}", stopped.body);
    let stopped: Value = serde_json::from_str(&stopped.body).unwrap();
    assert_eq!(stopped["status"], "stopping");
    let mut child = guard.take();
    assert_eq!(
        sigterm_and_wait(&mut child, Duration::from_secs(5)).code(),
        Some(0)
    );

    let _ = s3_stop.send(true);
    db.finish().await;
}
