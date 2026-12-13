use super::*;

#[tokio::test]
async fn post_and_get_check_order_every_neighbour_pair_and_switch_dto() {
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
    let org1 = Uuid::now_v7();
    let host = Uuid::now_v7();
    let created = create_org_with_owner(
        &mut tx,
        &auth_svc,
        OrgCreation::Bootstrap,
        org1,
        "Org1",
        host,
        "host@org1.test",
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

    let (alice, alice_cookie) = make_session_cookie(
        &db.pool,
        &auth_svc,
        org1,
        "alice@org1.test",
        "Alice",
        OrgRole::Member,
    )
    .await;
    let (bob, bob_cookie) = make_session_cookie(
        &db.pool,
        &auth_svc,
        org1,
        "bob@org1.test",
        "Bob",
        OrgRole::Member,
    )
    .await;
    let (_, out_cookie) = make_session_cookie(
        &db.pool,
        &auth_svc,
        org1,
        "nonpart@org1.test",
        "NonPart",
        OrgRole::Member,
    )
    .await;

    let app_no_media = build_app(db.pool.clone(), Arc::clone(&auth_svc), None);
    let media: Arc<dyn MediaPlane> = Arc::new(NoopMediaPlane::new(None));
    let app = build_app(
        db.pool.clone(),
        Arc::clone(&auth_svc),
        Some(Arc::clone(&media)),
    );

    // Pair (1, 2): no media plane + malformed id -> 503 (not 400).
    let (st, j) = send_req(
        &app_no_media,
        post_msg_req(&host_cookie, "bad-uuid", None, json!({"body": "x"})),
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(j["error"]["code"], "unavailable");
    let (st, j) = send_req(
        &app_no_media,
        Request::builder()
            .method("GET")
            .uri("/v1/meetings/bad-uuid/messages")
            .header(header::COOKIE, &host_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(j["error"]["code"], "unavailable");

    // Pair (2a, 1): no session even with no media plane -> 401.
    let (st, j) = send_req(
        &app_no_media,
        Request::builder()
            .method("POST")
            .uri("/v1/meetings/bad-uuid/messages")
            .header("origin", WEB_ORIGIN)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(j["error"]["code"], "unauthenticated");

    // Create a scheduled meeting (with lobby enabled).
    let (st, sched_res) = send_req(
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
                    "title": "Check Order",
                    "participantIds": [alice.to_string(), bob.to_string()],
                    "isLobbyEnabled": true
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(sched_res["isChatEnabled"], true);
    let sched_id = sched_res["id"].as_str().unwrap().to_owned();

    // Pair (2b, 3): malformed id -> 400 invalid_request (not 404).
    let (st, j) = send_req(
        &app,
        post_msg_req(&host_cookie, "bad-uuid", Some("k1"), json!({"body": "hi"})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(j["error"]["code"], "invalid_request");
    assert_eq!(j["error"]["errors"][0]["field"], "id");

    // Pair (3, 4 non-participant): wrong Content-Type & bad body -> 404 not_found (not 415 or 400).
    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{sched_id}/messages"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &out_cookie)
            .header(header::CONTENT_TYPE, "text/plain")
            .body(Body::from("not json"))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(j["error"]["code"], "not_found");
    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("GET")
            .uri(format!("/v1/meetings/{sched_id}/messages?limit=-1"))
            .header(header::COOKIE, &out_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(j["error"]["code"], "not_found");

    // Pair (3, 4 call meeting): wrong Content-Type -> 409 conflict (not 415).
    let msg_svc = achilles_message::MessageService::new(
        db.pool.clone(),
        Arc::new(PgPermissionService::new(db.pool.clone())),
        Arc::new(Notify::new()),
    );
    let host_msg_caller = achilles_message::Caller {
        user_id: host,
        org_id: org1,
        role: OrgRole::Member,
        request_id: None,
    };
    let conv = msg_svc
        .create_channel(
            &host_msg_caller,
            achilles_message::CreateChannelInput {
                name: "Call Room".to_owned(),
                description: String::new(),
                member_ids: vec![alice.to_string()],
                is_external: false,
            },
        )
        .await
        .unwrap();
    let call_svc = CallService::new(
        db.pool.clone(),
        Arc::new(PgPermissionService::new(db.pool.clone())),
        Some(Arc::clone(&media)),
        Arc::new(Notify::new()),
        Arc::new(achilles_message::CardRegistry::with_builtins()),
    );
    let call = call_svc
        .start_call(
            &achilles_meetings::Caller {
                user_id: host,
                org_id: org1,
                role: OrgRole::Member,
                request_id: None,
            },
            StartCallInput {
                conversation_id: conv.id,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_meeting_id = call.call.snapshot.meeting_id.to_string();

    let (st, call_m) = send_req(
        &app,
        Request::builder()
            .method("GET")
            .uri(format!("/v1/meetings/{call_meeting_id}"))
            .header(header::COOKIE, &host_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(call_m["isChatEnabled"], true);

    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/v1/meetings/{call_meeting_id}"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"isChatEnabled": false}).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(j["error"]["code"], "conflict");

    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{call_meeting_id}/messages"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "text/plain")
            .body(Body::from("not json"))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(j["error"]["code"], "conflict");
    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("GET")
            .uri(format!("/v1/meetings/{call_meeting_id}/messages?limit=-1"))
            .header(header::COOKIE, &host_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(j["error"]["code"], "conflict");

    // Step 4: 415, bad JSON, unknown field, wrong type, combined field errors, 413 body limit.
    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{sched_id}/messages"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "text/plain")
            .body(Body::from(r#"{"body":"hi"}"#))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(j["error"]["code"], "unsupported_media_type");

    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{sched_id}/messages"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from("{bad"))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(j["error"]["code"], "invalid_request");

    let (st, j) = send_req(
        &app,
        post_msg_req(
            &host_cookie,
            &sched_id,
            Some("k1"),
            json!({"body": "hi", "extra": 1}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(j["error"]["code"], "invalid_request");

    let (st, j) = send_req(
        &app,
        post_msg_req(&host_cookie, &sched_id, Some("k1"), json!({"body": 123})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(j["error"]["code"], "invalid_request");

    // Empty body + bad Idempotency-Key -> both errors reported together.
    let (st, j) = send_req(
        &app,
        post_msg_req(
            &host_cookie,
            &sched_id,
            Some("sys.bad"),
            json!({"body": "   "}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(j["error"]["code"], "invalid_request");
    let errs = j["error"]["errors"].as_array().unwrap();
    assert_eq!(errs.len(), 2);
    assert!(
        errs.iter()
            .any(|e| e["field"] == "/body" && e["code"] == "required")
    );
    assert!(
        errs.iter()
            .any(|e| e["field"] == "Idempotency-Key" && e["code"] == "invalid")
    );

    // 64 KiB body limit on meetings router -> 413 payload_too_large.
    let big = "a".repeat(65 * 1024);
    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{sched_id}/messages"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .header("Idempotency-Key", "k-big")
            .body(Body::from(format!(r#"{{"body":"{big}"}}"#)))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(j["error"]["code"], "payload_too_large");

    // Pair (7, 8): idle meeting + pending non-host -> 409 meeting_not_live (not meeting_not_admitted).
    let (st, j) = send_req(
        &app,
        post_msg_req(
            &alice_cookie,
            &sched_id,
            Some("k-a1"),
            json!({"body": "hi"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(j["error"]["code"], "meeting_not_live");

    // Start scheduled meeting (live, lobby on).
    let (st, _) = send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{sched_id}/join"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // PATCH validation (`null` and `invalid_type`), non-host 403, and combined patch.
    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/v1/meetings/{sched_id}"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"isChatEnabled": null}).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(j["error"]["errors"][0]["field"], "/isChatEnabled");
    assert_eq!(j["error"]["errors"][0]["code"], "null_not_allowed");

    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/v1/meetings/{sched_id}"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"isChatEnabled": "nope"}).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(j["error"]["errors"][0]["field"], "/isChatEnabled");
    assert_eq!(j["error"]["errors"][0]["code"], "invalid_type");

    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/v1/meetings/{sched_id}"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &alice_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"isChatEnabled": false}).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(j["error"]["code"], "permission_denied");

    let (st, patched) = send_req(
        &app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/v1/meetings/{sched_id}"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({"isLocked": true, "isLobbyEnabled": true, "isChatEnabled": false})
                    .to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(patched["isChatEnabled"], false);
    assert_eq!(patched["isLocked"], true);

    // Pair (8, 9): live meeting with switch off, pending alice -> 409 meeting_not_admitted (not meeting_chat_disabled).
    let (st, j) = send_req(
        &app,
        post_msg_req(
            &alice_cookie,
            &sched_id,
            Some("k-a2"),
            json!({"body": "hi"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(j["error"]["code"], "meeting_not_admitted");

    // Admit bob -> admitted and switch off -> 409 meeting_chat_disabled.
    let (st, _) = send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{sched_id}/participants/{bob}/admit"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, j) = send_req(
        &app,
        post_msg_req(&bob_cookie, &sched_id, Some("k-b1"), json!({"body": "hi"})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(j["error"]["code"], "meeting_chat_disabled");

    // Turn chat back on, bob sends a message (201), then kick bob.
    let (st, _) = send_req(
        &app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/v1/meetings/{sched_id}"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"isChatEnabled": true}).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, bob_msg) = send_req(
        &app,
        post_msg_req(
            &bob_cookie,
            &sched_id,
            Some("k-b-sent"),
            json!({"body": "line1\n\tline2"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(bob_msg["seq"], 1);
    assert_eq!(bob_msg["sessionNumber"], 1);
    assert_eq!(bob_msg["body"], "line1\n\tline2");

    let (st, _) = send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{sched_id}/participants/{bob}/kick"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Pair (4, 5): rejected bob with invalid body + missing key -> 400 invalid_request (not 409 meeting_rejected).
    let (st, j) = send_req(
        &app,
        post_msg_req(&bob_cookie, &sched_id, None, json!({"body": ""})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(j["error"]["code"], "invalid_request");

    // Pair (5, 6): rejected bob replaying key `k-b-sent` -> 409 meeting_rejected (not 201 replay).
    let (st, j) = send_req(
        &app,
        post_msg_req(
            &bob_cookie,
            &sched_id,
            Some("k-b-sent"),
            json!({"body": "line1\n\tline2"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(j["error"]["code"], "meeting_rejected");

    // GET when pending or rejected: invalid query params -> 400; valid query -> 200 empty page.
    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("GET")
            .uri(format!("/v1/meetings/{sched_id}/messages?limit=0"))
            .header(header::COOKIE, &bob_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(j["error"]["code"], "invalid_request");

    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("GET")
            .uri(format!("/v1/meetings/{sched_id}/messages"))
            .header(header::COOKIE, &bob_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(j, json!({ "data": [], "nextCursor": null }));

    // Instant meeting: pair (6, 7) after end, and pair (7, 8) after end.
    let (st, inst) = send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri("/v1/meetings")
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "kind": "instant",
                    "title": "Ended Order",
                    "participantIds": [alice.to_string()],
                    "isLobbyEnabled": true
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let inst_id = inst["id"].as_str().unwrap().to_owned();
    send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{inst_id}/join"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    let (st, host_inst_msg) = send_req(
        &app,
        post_msg_req(
            &host_cookie,
            &inst_id,
            Some("k-inst"),
            json!({"body": "before end"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // End instant meeting -> ended.
    send_req(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/v1/meetings/{inst_id}/end"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;

    // PATCH on ended meeting -> 409 meeting_ended.
    let (st, j) = send_req(
        &app,
        Request::builder()
            .method("PATCH")
            .uri(format!("/v1/meetings/{inst_id}"))
            .header("origin", WEB_ORIGIN)
            .header(header::COOKIE, &host_cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"isChatEnabled": false}).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(j["error"]["code"], "meeting_ended");

    // Pair (6, 7): replay after end -> 201 (not 409 meeting_ended); different body -> 409 conflict.
    let (st, replay) = send_req(
        &app,
        post_msg_req(
            &host_cookie,
            &inst_id,
            Some("k-inst"),
            json!({"body": "before end"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(replay, host_inst_msg);
    let (st, j) = send_req(
        &app,
        post_msg_req(
            &host_cookie,
            &inst_id,
            Some("k-inst"),
            json!({"body": "other"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(j["error"]["code"], "conflict");

    // Pair (7, 8): pending alice on ended meeting -> 409 meeting_ended (not meeting_not_admitted).
    let (st, j) = send_req(
        &app,
        post_msg_req(
            &alice_cookie,
            &inst_id,
            Some("k-a-end"),
            json!({"body": "hi"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(j["error"]["code"], "meeting_ended");

    // GET as host returns the message with exact shape.
    let (st, list_res) = send_req(
        &app,
        Request::builder()
            .method("GET")
            .uri(format!("/v1/meetings/{inst_id}/messages"))
            .header(header::COOKIE, &host_cookie)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        list_res,
        json!({ "data": [host_inst_msg], "nextCursor": null })
    );

    db.finish().await;
}
