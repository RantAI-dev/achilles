//! HTTP tests of `PUT /v1/meetings/{id}/recordings/{recordingId}/consent`, of a start that names
//! the host's connection, and of `isConsentEnforced`.

use super::*;

struct World {
    db: TestDb,
    app: Router,
    app_no_media: Router,
    /// The same server with recording switched off in its configuration.
    app_recording_off: Router,
    org_id: Uuid,
    host_id: Uuid,
    member_id: Uuid,
    guest_id: Uuid,
    host: String,
    member: String,
    guest: String,
    /// A member of the organization who is not on the meeting.
    outsider: String,
    meeting_id: Uuid,
}

/// One stored answer: user, connection, revision, decision, source.
type Answer = (Uuid, String, i32, String, String);

impl World {
    /// A running meeting without a lobby. The host, a member and a guest have joined it.
    async fn new() -> Self {
        let db = TestDb::new().await;
        let auth_svc = Arc::new(AuthService::new(
            db.pool.clone(),
            Arc::new(LogOnly),
            AuthSettings {
                web_origin: WEB_ORIGIN.to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let (org_id, host_id) = (Uuid::now_v7(), Uuid::now_v7());
        let mut tx = db.pool.begin().await.unwrap();
        let owner = create_org_with_owner(
            &mut tx,
            &auth_svc,
            OrgCreation::Bootstrap,
            org_id,
            "AnswerOrg",
            host_id,
            "host@answer.test",
            "Host",
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        let host = sign_in(&auth_svc, &owner.link).await;
        let (member_id, member) = person(&db.pool, &auth_svc, org_id, "member").await;
        let (guest_id, guest) = person(&db.pool, &auth_svc, org_id, "guest").await;
        let (_, outsider) = person(&db.pool, &auth_svc, org_id, "outsider").await;
        sqlx::query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2")
            .bind(org_id)
            .bind(guest_id)
            .execute(&db.pool)
            .await
            .unwrap();

        let quota = 53_687_091_200;
        let app = build_app(
            db.pool.clone(),
            Arc::clone(&auth_svc),
            true,
            true,
            true,
            quota,
        );
        let app_no_media = build_app(
            db.pool.clone(),
            Arc::clone(&auth_svc),
            false,
            true,
            true,
            quota,
        );
        let app_recording_off = build_app(
            db.pool.clone(),
            Arc::clone(&auth_svc),
            true,
            true,
            false,
            quota,
        );
        let meeting = json!({
            "kind": "scheduled",
            "title": "Budget review",
            "participantIds": [member_id.to_string(), guest_id.to_string()],
        });
        let (status, created) = send(&app, "POST", "/v1/meetings", &host, &meeting).await;
        assert_eq!(status, StatusCode::CREATED);
        let meeting_id = Uuid::parse_str(created["id"].as_str().unwrap()).unwrap();
        for cookie in [&host, &member, &guest] {
            let path = format!("/v1/meetings/{meeting_id}/join");
            let (status, _) = send(&app, "POST", &path, cookie, &json!({})).await;
            assert_eq!(status, StatusCode::OK);
        }
        Self {
            db,
            app,
            app_no_media,
            app_recording_off,
            org_id,
            host_id,
            member_id,
            guest_id,
            host,
            member,
            guest,
            outsider,
            meeting_id,
        }
    }

    fn recordings_path(&self) -> String {
        format!("/v1/meetings/{}/recordings", self.meeting_id)
    }

    fn consent_path(&self, recording_id: Uuid) -> String {
        format!("{}/{recording_id}/consent", self.recordings_path())
    }

    async fn start(&self, body: &Value) -> Uuid {
        let path = self.recordings_path();
        let (status, recording) = send(&self.app, "POST", &path, &self.host, body).await;
        assert_eq!(status, StatusCode::CREATED);
        Uuid::parse_str(recording["id"].as_str().unwrap()).unwrap()
    }

    async fn put(&self, cookie: &str, recording_id: Uuid, body: &Value) -> (StatusCode, Value) {
        let path = self.consent_path(recording_id);
        send(&self.app, "PUT", &path, cookie, body).await
    }

    /// Removes a recording, because only one may be active at a time.
    async fn remove(&self, recording_id: Uuid) {
        sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
            .bind(recording_id)
            .execute(&self.db.pool)
            .await
            .unwrap();
    }

    async fn insert_rust_recording(&self) -> Uuid {
        let (session_number, room_name): (i32, String) =
            sqlx::query_as("SELECT session_number, livekit_room_name FROM meetings WHERE id = $1")
                .bind(self.meeting_id)
                .fetch_one(&self.db.pool)
                .await
                .unwrap();
        let id = Uuid::now_v7();
        let new = NewRecording {
            id,
            org_id: self.org_id,
            meeting_id: self.meeting_id,
            session_number,
            livekit_room_name: room_name,
            started_by: Some(self.host_id),
        };
        let mut tx = self.db.pool.begin().await.unwrap();
        assert!(
            insert_starting_rust(&mut tx, &new, &[5_u8; 32], "0a1b2c3d")
                .await
                .unwrap()
        );
        tx.commit().await.unwrap();
        id
    }

    async fn answers(&self, recording_id: Uuid) -> Vec<Answer> {
        sqlx::query_as(
            "SELECT mp.user_id, c.connection_id, c.revision, c.decision, c.source \
             FROM meeting_recording_consents c \
             JOIN meeting_participants mp ON mp.id = c.participant_id \
             WHERE c.recording_id = $1 ORDER BY c.decided_at, c.id",
        )
        .bind(recording_id)
        .fetch_all(&self.db.pool)
        .await
        .unwrap()
    }

    /// `isDeviceHoldRequired` on the detail and on a join, as `app` answers them.
    async fn hold_in_answers(&self, app: &Router) -> [Value; 2] {
        let detail_path = format!("/v1/meetings/{}", self.meeting_id);
        let join_path = format!("{detail_path}/join");
        let cookie = Some(self.member.as_str());
        let (status, _, detail) = req(app, "GET", &detail_path, cookie, None, None, None).await;
        assert_eq!(status, StatusCode::OK);
        let (status, joined) = send(app, "POST", &join_path, &self.member, &json!({})).await;
        assert_eq!(status, StatusCode::OK);
        [detail, joined].map(|m| m["isDeviceHoldRequired"].clone())
    }

    /// `isConsentEnforced` and `isOptIn` on the detail, the list and a join.
    async fn recorder_in_answers(&self) -> [[Value; 2]; 3] {
        let detail_path = format!("/v1/meetings/{}", self.meeting_id);
        let join_path = format!("{detail_path}/join");
        let get = |path: String| async move {
            let cookie = Some(self.member.as_str());
            let (status, _, body) = req(&self.app, "GET", &path, cookie, None, None, None).await;
            assert_eq!(status, StatusCode::OK);
            body
        };
        let detail = get(detail_path).await;
        let list = get("/v1/meetings".to_owned()).await;
        let (status, joined) = send(&self.app, "POST", &join_path, &self.member, &json!({})).await;
        assert_eq!(status, StatusCode::OK);
        let listed = list["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == self.meeting_id.to_string())
            .unwrap();
        [&detail, listed, &joined].map(|m| {
            ["isConsentEnforced", "isOptIn"].map(|field| m["activeRecording"][field].clone())
        })
    }
}

async fn sign_in(auth_svc: &AuthService, link: &str) -> String {
    let client = ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    };
    let token = link.rsplit_once("/invite/").unwrap().1;
    let session = auth_svc
        .accept_invite(token, "strong-password-1234", None, &client)
        .await
        .unwrap();
    format!("achilles_session={}", session.token)
}

async fn person(pool: &PgPool, auth_svc: &AuthService, org_id: Uuid, name: &str) -> (Uuid, String) {
    let mut tx = pool.begin().await.unwrap();
    let invite = auth_svc
        .prepare_invite(
            &mut tx,
            NewInvite {
                org_id,
                email: format!("{name}@answer.test"),
                display_name: name.to_owned(),
                role: OrgRole::Member,
                invited_by: None,
            },
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    (invite.user_id, sign_in(auth_svc, &invite.link).await)
}

/// A JSON request of a signed-in person from the web app's own origin.
async fn send(
    app: &Router,
    method: &str,
    path: &str,
    cookie: &str,
    body: &Value,
) -> (StatusCode, Value) {
    let (status, _, answer) = req(
        app,
        method,
        path,
        Some(cookie),
        Some(WEB_ORIGIN),
        Some("application/json"),
        Some(&body.to_string()),
    )
    .await;
    (status, answer)
}

fn stay(connection_id: &str, revision: i32) -> Value {
    json!({ "connectionId": connection_id, "decision": "stay", "revision": revision })
}

fn withdraw(connection_id: &str, revision: i32) -> Value {
    json!({ "connectionId": connection_id, "decision": "withdraw", "revision": revision })
}

fn prompt(user_id: Uuid, connection_id: &str, revision: i32, decision: &str) -> Answer {
    (
        user_id,
        connection_id.to_owned(),
        revision,
        decision.to_owned(),
        "prompt".to_owned(),
    )
}

fn assert_error(answer: &(StatusCode, Value), status: StatusCode, code: &str) {
    assert_eq!(
        (answer.0, answer.1["error"]["code"].as_str()),
        (status, Some(code))
    );
}

#[tokio::test]
async fn an_answer_is_stored_for_the_person_of_the_session_only() {
    let w = World::new().await;
    let rec = w.start(&json!({})).await;

    let (status, body) = w.put(&w.member, rec, &stay("PA_member_1", 1)).await;
    assert_eq!(status, StatusCode::OK);
    let mut keys: Vec<&str> = body
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(keys, ["connectionId", "decidedAt", "decision", "revision"]);
    assert_eq!(body["connectionId"], "PA_member_1");
    assert_eq!(body["decision"], "stay");
    assert_eq!(body["revision"], 1);
    let decided_at = body["decidedAt"].as_str().unwrap();
    assert_eq!((decided_at.len(), decided_at.ends_with('Z')), (24, true));

    // The same answer again is the same row.
    assert_eq!(
        w.put(&w.member, rec, &stay("PA_member_1", 1)).await,
        (StatusCode::OK, body)
    );

    // A guest answers for themselves, and naming somebody else is refused.
    assert_eq!(
        w.put(&w.guest, rec, &stay("PA_guest_1", 1)).await.0,
        StatusCode::OK
    );
    for field in ["participantId", "userId", "identity"] {
        let mut body = stay("PA_guest_2", 1);
        body[field] = json!(w.member_id.to_string());
        assert_error(
            &w.put(&w.guest, rec, &body).await,
            StatusCode::BAD_REQUEST,
            "invalid_request",
        );
    }
    assert_eq!(
        w.answers(rec).await,
        [
            prompt(w.member_id, "PA_member_1", 1, "stay"),
            prompt(w.guest_id, "PA_guest_1", 1, "stay"),
        ]
    );
    w.db.finish().await;
}

#[tokio::test]
async fn an_answer_is_refused_in_the_order_of_the_other_recording_routes() {
    let w = World::new().await;
    let rec = w.start(&json!({})).await;
    let path = w.consent_path(rec);
    let body = stay("PA_1", 1);
    let raw = body.to_string();
    let json_type = Some("application/json");

    let (status, _, _) = req(
        &w.app_no_media,
        "PUT",
        &path,
        None,
        Some(WEB_ORIGIN),
        json_type,
        Some(&raw),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = req(
        &w.app_no_media,
        "PUT",
        &path,
        Some(&w.member),
        Some("http://evil.test"),
        json_type,
        Some(&raw),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_error(
        &send(&w.app_no_media, "PUT", &path, &w.member, &json!({})).await,
        StatusCode::SERVICE_UNAVAILABLE,
        "unavailable",
    );

    for bad in [
        json!({}),
        json!({ "connectionId": "PA_1", "decision": "maybe", "revision": 1 }),
        json!({ "connectionId": "PA_1", "decision": "stay", "revision": "1" }),
        json!({ "connectionId": "PA_1", "decision": "stay" }),
        stay("PA_1", 0),
        stay("PA_1", 1_000_001),
        stay("", 1),
        stay("PA 1", 1),
        stay(&"p".repeat(129), 1),
    ] {
        assert_error(
            &w.put(&w.member, rec, &bad).await,
            StatusCode::BAD_REQUEST,
            "invalid_request",
        );
    }
    for bad_path in [
        format!("/v1/meetings/not-a-uuid/recordings/{rec}/consent"),
        format!("{}/not-a-uuid/consent", w.recordings_path()),
    ] {
        assert_error(
            &send(&w.app, "PUT", &bad_path, &w.member, &body).await,
            StatusCode::BAD_REQUEST,
            "invalid_request",
        );
    }

    assert_error(
        &w.put(&w.outsider, rec, &body).await,
        StatusCode::NOT_FOUND,
        "not_found",
    );
    assert_error(
        &w.put(&w.member, Uuid::now_v7(), &body).await,
        StatusCode::NOT_FOUND,
        "not_found",
    );
    // The host is on both meetings, but the recording belongs to the first one.
    let instant = json!({ "kind": "instant", "title": "Hiring sync", "participantIds": [] });
    let (status, other) = send(&w.app, "POST", "/v1/meetings", &w.host, &instant).await;
    assert_eq!(status, StatusCode::CREATED);
    let other_path = format!(
        "/v1/meetings/{}/recordings/{rec}/consent",
        other["id"].as_str().unwrap()
    );
    assert_error(
        &send(&w.app, "PUT", &other_path, &w.host, &body).await,
        StatusCode::NOT_FOUND,
        "not_found",
    );
    assert_eq!(w.answers(rec).await, []);
    w.db.finish().await;
}

#[tokio::test]
async fn a_withdrawal_depends_on_the_recorder_and_a_stay_on_the_status() {
    let w = World::new().await;
    let egress = w.start(&json!({})).await;
    assert_error(
        &w.put(&w.member, egress, &withdraw("PA_1", 1)).await,
        StatusCode::CONFLICT,
        "recording_withdrawal_not_supported",
    );
    assert_eq!(w.answers(egress).await, []);
    let stop = format!("{}/{egress}/stop", w.recordings_path());
    let (status, _) = send(&w.app, "POST", &stop, &w.host, &json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_error(
        &w.put(&w.member, egress, &stay("PA_1", 1)).await,
        StatusCode::CONFLICT,
        "recording_not_active",
    );
    assert_eq!(w.answers(egress).await, []);
    w.remove(egress).await;

    let rust = w.insert_rust_recording().await;
    assert_eq!(
        w.put(&w.member, rust, &stay("PA_1", 1)).await.0,
        StatusCode::OK
    );
    let (status, body) = w.put(&w.member, rust, &withdraw("PA_1", 2)).await;
    assert_eq!(
        (status, &body["decision"]),
        (StatusCode::OK, &json!("withdraw"))
    );
    // An older answer that arrives late gets the newest one back.
    let (status, late) = w.put(&w.member, rust, &stay("PA_1", 1)).await;
    assert_eq!((status, late), (StatusCode::OK, body));
    assert_eq!(
        w.answers(rust).await,
        [
            prompt(w.member_id, "PA_1", 1, "stay"),
            prompt(w.member_id, "PA_1", 2, "withdraw"),
        ]
    );
    w.db.finish().await;
}

#[tokio::test]
async fn an_overtaken_withdrawal_answers_the_newest_stay_and_stores_nothing() {
    let w = World::new().await;
    let rust = w.insert_rust_recording().await;
    let (status, newest) = w.put(&w.member, rust, &stay("PA_1", 9)).await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = w.put(&w.member, rust, &withdraw("PA_1", 3)).await;
    assert_eq!(
        (status, &body["decision"], &body["revision"]),
        (StatusCode::OK, &json!("stay"), &json!(9))
    );
    assert_eq!(body, newest);
    assert_eq!(
        w.answers(rust).await,
        [prompt(w.member_id, "PA_1", 9, "stay")]
    );

    // Sent again above the revision of that answer, it is stored.
    let (status, body) = w.put(&w.member, rust, &withdraw("PA_1", 10)).await;
    assert_eq!(
        (status, &body["decision"]),
        (StatusCode::OK, &json!("withdraw"))
    );
    // No Stay can leave a withdrawal without a higher revision.
    let (status, body) = w.put(&w.member, rust, &withdraw("PA_1", i32::MAX)).await;
    assert_eq!(
        (status, &body["revision"]),
        (StatusCode::OK, &json!(i32::MAX))
    );
    w.db.finish().await;
}

#[tokio::test]
async fn a_repeated_withdrawal_above_the_limit_answers_the_newest_row() {
    let w = World::new().await;
    let rust = w.insert_rust_recording().await;
    for revision in 1..=20 {
        let (status, _) = w.put(&w.member, rust, &stay("PA_1", revision)).await;
        assert_eq!(status, StatusCode::OK);
    }
    assert_error(
        &w.put(&w.member, rust, &stay("PA_1", 21)).await,
        StatusCode::CONFLICT,
        "conflict",
    );
    let (status, newest) = w.put(&w.member, rust, &withdraw("PA_1", 21)).await;
    assert_eq!(
        (status, &newest["decision"], &newest["revision"]),
        (StatusCode::OK, &json!("withdraw"), &json!(21))
    );
    let rows = w.answers(rust).await;
    assert_eq!(rows.len(), 21);

    // The same withdrawal under a new number stores nothing, and a Stay is refused.
    assert_eq!(
        w.put(&w.member, rust, &withdraw("PA_1", 22)).await,
        (StatusCode::OK, newest)
    );
    assert_error(
        &w.put(&w.member, rust, &stay("PA_1", 22)).await,
        StatusCode::CONFLICT,
        "conflict",
    );
    assert_eq!(w.answers(rust).await, rows);
    w.db.finish().await;
}

#[tokio::test]
async fn a_withdrawal_on_a_connection_above_the_limit_is_answered() {
    let w = World::new().await;
    let rust = w.insert_rust_recording().await;
    for n in 1..=50 {
        let (status, _) = w.put(&w.member, rust, &stay(&format!("PA_{n}"), 1)).await;
        assert_eq!(status, StatusCode::OK);
    }

    let (status, body) = w.put(&w.member, rust, &withdraw("PA_51", 3)).await;
    let decided_at = body["decidedAt"].as_str().unwrap_or_default();
    assert_eq!(decided_at.len(), "2026-11-11T08:30:00.000Z".len(), "{body}");
    assert!(decided_at.ends_with('Z'), "{body}");
    assert_eq!(
        (status, &body),
        (
            StatusCode::OK,
            &json!({
                "connectionId": "PA_51",
                "decision": "withdraw",
                "revision": 3,
                "decidedAt": decided_at,
            })
        )
    );
    assert_eq!(w.answers(rust).await.len(), 50);
    w.db.finish().await;
}

#[tokio::test]
async fn a_repeated_answer_is_answered_after_the_recording_ended() {
    let w = World::new().await;
    let rec = w.start(&json!({})).await;
    let first = w.put(&w.member, rec, &stay("PA_1", 1)).await;
    assert_eq!(first.0, StatusCode::OK);
    let stop = format!("{}/{rec}/stop", w.recordings_path());
    let (status, _) = send(&w.app, "POST", &stop, &w.host, &json!({})).await;
    assert_eq!(status, StatusCode::OK);

    assert_eq!(w.put(&w.member, rec, &stay("PA_1", 1)).await, first);
    assert_error(
        &w.put(&w.member, rec, &stay("PA_1", 2)).await,
        StatusCode::CONFLICT,
        "recording_not_active",
    );
    assert_eq!(w.answers(rec).await.len(), 1);
    w.db.finish().await;
}

#[tokio::test]
async fn a_start_stores_the_hosts_answer_only_when_it_names_a_connection() {
    let w = World::new().await;
    let path = w.recordings_path();

    let rec = w.start(&json!({ "connectionId": "PA_host_1" })).await;
    assert_eq!(
        w.answers(rec).await,
        [(
            w.host_id,
            "PA_host_1".to_owned(),
            1,
            "stay".to_owned(),
            "host_start".to_owned()
        )]
    );
    w.remove(rec).await;

    let rec = w.start(&json!({})).await;
    assert_eq!(w.answers(rec).await, []);
    w.remove(rec).await;

    let (status, _, started) = req(
        &w.app,
        "POST",
        &path,
        Some(&w.host),
        Some(WEB_ORIGIN),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let rec = Uuid::parse_str(started["id"].as_str().unwrap()).unwrap();
    assert_eq!(w.answers(rec).await, []);
    w.remove(rec).await;

    for bad in [
        json!({ "connectionId": "PA host" }),
        json!({ "connectionId": 7 }),
        json!({ "connection": "PA_host_1" }),
    ] {
        assert_error(
            &send(&w.app, "POST", &path, &w.host, &bad).await,
            StatusCode::BAD_REQUEST,
            "invalid_request",
        );
    }
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM meeting_recordings")
        .fetch_one(&w.db.pool)
        .await
        .unwrap();
    assert_eq!(left, 0);
    w.db.finish().await;
}

#[tokio::test]
async fn what_the_recorder_does_is_in_every_answer_with_an_active_recording() {
    let w = World::new().await;
    let egress = w.start(&json!({})).await;
    assert_eq!(
        w.recorder_in_answers().await,
        [(); 3].map(|()| [json!(false), json!(false)])
    );
    w.remove(egress).await;
    w.insert_rust_recording().await;
    assert_eq!(
        w.recorder_in_answers().await,
        [(); 3].map(|()| [json!(false), json!(true)])
    );
    w.db.finish().await;
}

#[tokio::test]
async fn devices_are_held_after_a_reconnect_where_recording_is_switched_on() {
    let w = World::new().await;
    assert_eq!(w.hold_in_answers(&w.app).await, [json!(true), json!(true)]);
    w.start(&json!({})).await;
    assert_eq!(w.hold_in_answers(&w.app).await, [json!(true), json!(true)]);
    w.db.finish().await;
}

#[tokio::test]
async fn devices_are_held_after_a_reconnect_while_a_recording_is_active() {
    let w = World::new().await;
    let rec = w.start(&json!({})).await;
    for (status, held) in [
        ("starting", true),
        ("recording", true),
        ("stopping", true),
        ("processing", false),
    ] {
        sqlx::query(
            "UPDATE meeting_recordings \
             SET status = $2, \
                 end_reason = CASE WHEN $2 IN ('stopping', 'processing') THEN 'host_stopped' END, \
                 ended_at = CASE WHEN $2 = 'processing' THEN now() END \
             WHERE id = $1",
        )
        .bind(rec)
        .bind(status)
        .execute(&w.db.pool)
        .await
        .unwrap();
        assert_eq!(
            w.hold_in_answers(&w.app_recording_off).await,
            [json!(held), json!(held)],
            "{status}"
        );
    }
    w.db.finish().await;
}

#[tokio::test]
async fn devices_are_not_held_after_a_reconnect_where_nothing_can_be_recorded() {
    let w = World::new().await;
    assert_eq!(
        w.hold_in_answers(&w.app_recording_off).await,
        [json!(false), json!(false)]
    );
    w.db.finish().await;
}

#[tokio::test]
async fn the_meeting_list_does_not_say_whether_devices_are_held() {
    let w = World::new().await;
    let (status, _, list) = req(
        &w.app,
        "GET",
        "/v1/meetings",
        Some(&w.member),
        None,
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let rows = list["data"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert!(rows[0].get("isDeviceHoldRequired").is_none());
    w.db.finish().await;
}
