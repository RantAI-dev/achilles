use super::*;

#[derive(Clone)]
struct LogSink(Arc<Mutex<Vec<u8>>>);

impl Write for LogSink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl LogSink {
    fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }
}

#[tokio::test]
async fn marker_text_never_leaks_to_logs_audit_outbox_or_errors() {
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
    let mut tx = db.pool.begin().await.unwrap();
    let org = Uuid::now_v7();
    let host = Uuid::now_v7();
    let created = create_org_with_owner(
        &mut tx,
        &auth_svc,
        OrgCreation::Bootstrap,
        org,
        "Org",
        host,
        "host@leak.test",
        "Host",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let token = created.link.rsplit_once("/invite/").unwrap().1.to_owned();
    let host_sess = auth_svc
        .accept_invite(
            &token,
            "strong-password-1234",
            None,
            &ClientInfo {
                ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
                user_agent: None,
            },
        )
        .await
        .unwrap();
    let host_cookie = format!("achilles_session={}", host_sess.token);
    let (alice_id, alice_cookie) = make_session_cookie(
        &db.pool,
        &auth_svc,
        org,
        "alice@leak.test",
        "Alice",
        OrgRole::Member,
    )
    .await;

    let media: Arc<dyn MediaPlane> = Arc::new(NoopMediaPlane::new(None));
    let app = build_app(db.pool.clone(), Arc::clone(&auth_svc), Some(media));

    let (_, m_res) = send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri("/v1/meetings")
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "kind": "scheduled",
                    "title": "Leak Check",
                    "participantIds": [alice_id.to_string()],
                    "isLobbyEnabled": false
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await;
    let mid = m_res["id"].as_str().unwrap().to_owned();
    send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{mid}/join"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;

    let marker = "TOP-SECRET-MARKER-W3116-9911";
    let sink = LogSink(Arc::new(Mutex::new(Vec::new())));
    let make_sub = || {
        logging::subscriber(LevelFilter::DEBUG, {
            let w = sink.clone();
            move || w.clone()
        })
    };

    // 1. Accepted send with marker.
    let res = app
        .clone()
        .oneshot(post_msg_req(
            &host_cookie,
            &mid,
            Some("k-ok"),
            json!({ "body": marker }),
        ))
        .with_subscriber(make_sub())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);

    // 2. Replay conflict with another marker text.
    let marker_conflict = "TOP-SECRET-CONFLICT-MARKER-9922";
    let res = app
        .clone()
        .oneshot(post_msg_req(
            &host_cookie,
            &mid,
            Some("k-ok"),
            json!({ "body": marker_conflict }),
        ))
        .with_subscriber(make_sub())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CONFLICT);
    let err_bytes = res.into_body().collect().await.unwrap().to_bytes();
    assert!(!String::from_utf8_lossy(&err_bytes).contains(marker_conflict));

    // 3. Refused send (invalid control char and switch disabled).
    let marker_refused = "TOP-SECRET-REFUSED-MARKER-9933";
    let res = app
        .clone()
        .oneshot(post_msg_req(
            &host_cookie,
            &mid,
            Some("k-bad"),
            json!({ "body": format!("{marker_refused}\u{0007}") }),
        ))
        .with_subscriber(make_sub())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    let err_bytes = res.into_body().collect().await.unwrap().to_bytes();
    assert!(!String::from_utf8_lossy(&err_bytes).contains(marker_refused));

    send_req(
        &app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/v1/meetings/{mid}"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"isChatEnabled": false}).to_string()))
            .unwrap(),
    )
    .await;
    let res = app
        .clone()
        .oneshot(post_msg_req(
            &alice_cookie,
            &mid,
            Some("k-disabled"),
            json!({ "body": marker_refused }),
        ))
        .with_subscriber(make_sub())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CONFLICT);
    let err_bytes = res.into_body().collect().await.unwrap().to_bytes();
    assert!(!String::from_utf8_lossy(&err_bytes).contains(marker_refused));

    // 4. Database error on insert (trigger raises an exception).
    sqlx::raw_sql(
        "CREATE OR REPLACE FUNCTION test_fail_meeting_msg() RETURNS trigger AS $$ \
         BEGIN RAISE EXCEPTION 'forced insert failure'; END; \
         $$ LANGUAGE plpgsql; \
         CREATE TRIGGER trg_fail_meeting_msg BEFORE INSERT ON meeting_messages \
         FOR EACH ROW EXECUTE FUNCTION test_fail_meeting_msg();",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    let marker_db_err = "TOP-SECRET-DBERR-MARKER-9944";
    let res = app
        .clone()
        .oneshot(post_msg_req(
            &host_cookie,
            &mid,
            Some("k-dberr"),
            json!({ "body": marker_db_err }),
        ))
        .with_subscriber(make_sub())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let err_bytes = res.into_body().collect().await.unwrap().to_bytes();
    assert!(!String::from_utf8_lossy(&err_bytes).contains(marker_db_err));

    let all_logs = sink.text();
    for secret in [marker, marker_conflict, marker_refused, marker_db_err] {
        assert!(
            !all_logs.contains(secret),
            "secret {secret} leaked in logs: {all_logs}"
        );
    }

    let audit_texts: Vec<String> = sqlx::query_scalar("SELECT metadata::text FROM audit_logs")
        .fetch_all(&db.pool)
        .await
        .unwrap();
    let outbox_texts: Vec<String> = sqlx::query_scalar("SELECT payload::text FROM outbox_events")
        .fetch_all(&db.pool)
        .await
        .unwrap();
    for secret in [marker, marker_conflict, marker_refused, marker_db_err] {
        for row in &audit_texts {
            assert!(
                !row.contains(secret),
                "secret {secret} leaked in audit_logs"
            );
        }
        for row in &outbox_texts {
            assert!(
                !row.contains(secret),
                "secret {secret} leaked in outbox_events"
            );
        }
    }

    db.finish().await;
}
