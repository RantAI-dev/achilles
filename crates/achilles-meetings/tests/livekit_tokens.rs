#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W3-5 join tokens and webhook verification (plan behaviour 7 and 11).
//! Written by the lead before the build; do not edit to make them pass.

use achilles_core::config::LiveKitKeys;
use achilles_meetings::livekit::{LiveKitMediaPlane, NoopMediaPlane, WebhookVerifier};
use achilles_meetings::{JoinGrant, MediaPlane};
use base64ct::{Base64, Base64UrlUnpadded, Encoding};
use hmac::{KeyInit, Mac};
use serde_json::{Value, json};
use sha2_011::{Digest, Sha256};

const KEY: &str = "APIacceptancekey";
const SECRET: &str = "acceptance-secret-0123456789abcdef-0123";
const NOW: i64 = 1_765_000_000;

fn keys() -> LiveKitKeys {
    LiveKitKeys {
        api_key: KEY.to_owned(),
        api_secret: SECRET.to_owned(),
    }
}

fn grant() -> JoinGrant {
    JoinGrant {
        identity: "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90".to_owned(),
        name: "Chris Admin".to_owned(),
        metadata: r#"{"meetingId":"m","userId":"u","orgId":"o"}"#.to_owned(),
    }
}

fn hs256(signing_input: &str, secret: &str) -> String {
    let mut mac = hmac::Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(signing_input.as_bytes());
    Base64UrlUnpadded::encode_string(&mac.finalize().into_bytes())
}

fn sign(header: &Value, claims: &Value, secret: &str) -> String {
    let h = Base64UrlUnpadded::encode_string(header.to_string().as_bytes());
    let c = Base64UrlUnpadded::encode_string(claims.to_string().as_bytes());
    let sig = hs256(&format!("{h}.{c}"), secret);
    format!("{h}.{c}.{sig}")
}

fn body_sha(body: &[u8]) -> String {
    Base64::encode_string(&Sha256::digest(body))
}

/// Decodes `token`, checking its HS256 signature with SECRET.
fn decode(token: &str) -> (Value, Value) {
    let parts: Vec<&str> = token.split('.').collect();
    assert_eq!(parts.len(), 3, "{token}");
    assert_eq!(
        parts[2],
        hs256(&format!("{}.{}", parts[0], parts[1]), SECRET),
        "bad signature"
    );
    let header = serde_json::from_slice(&Base64UrlUnpadded::decode_vec(parts[0]).unwrap()).unwrap();
    let claims = serde_json::from_slice(&Base64UrlUnpadded::decode_vec(parts[1]).unwrap()).unwrap();
    (header, claims)
}

fn assert_join_token(plane: &dyn MediaPlane) {
    let token = plane.issue_join_token("m_room", &grant(), NOW).unwrap();
    assert_eq!(token.expires_at_secs, NOW + 60);
    let (header, claims) = decode(&token.token);
    assert_eq!(header["alg"], "HS256");
    assert_eq!(
        claims,
        json!({
            "iss": KEY,
            "sub": "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90",
            "name": "Chris Admin",
            "metadata": r#"{"meetingId":"m","userId":"u","orgId":"o"}"#,
            "nbf": NOW,
            "exp": NOW + 60,
            "video": {
                "room": "m_room",
                "roomJoin": true,
                "canPublish": true,
                "canSubscribe": true,
                "canPublishData": true
            }
        })
    );
}

#[test]
fn the_livekit_plane_signs_a_60_second_join_token_with_no_admin_grant() {
    let plane = LiveKitMediaPlane::new("http://livekit:7880", keys()).unwrap();
    assert_join_token(&plane);
}

#[test]
fn the_noop_plane_signs_the_same_token_with_configured_keys() {
    assert_join_token(&NoopMediaPlane::new(Some(keys())));
}

#[test]
fn the_noop_plane_without_keys_still_mints_a_token() {
    let token = NoopMediaPlane::new(None)
        .issue_join_token("m_room", &grant(), NOW)
        .unwrap();
    assert_eq!(token.expires_at_secs, NOW + 60);
    assert_eq!(token.token.split('.').count(), 3);
}

const BODY: &[u8] = br#"{"event":"room_started","id":"EV_1","room":{"name":"m_room"}}"#;

fn webhook_token(claims: &Value) -> String {
    sign(&json!({"alg": "HS256", "typ": "JWT"}), claims, SECRET)
}

fn good_claims() -> Value {
    json!({ "iss": KEY, "nbf": NOW, "exp": NOW + 300, "sha256": body_sha(BODY) })
}

#[test]
fn a_correctly_signed_webhook_verifies_raw_and_with_bearer() {
    let verifier = WebhookVerifier::new(keys());
    let token = webhook_token(&good_claims());
    verifier.verify(&token, BODY, NOW).unwrap();
    verifier
        .verify(&format!("Bearer {token}"), BODY, NOW)
        .unwrap();
}

#[test]
fn exp_and_nbf_allow_ten_seconds_of_skew_and_no_more() {
    let verifier = WebhookVerifier::new(keys());
    let token = webhook_token(&good_claims());
    verifier.verify(&token, BODY, NOW + 300 + 10).unwrap();
    assert!(verifier.verify(&token, BODY, NOW + 300 + 11).is_err());
    verifier.verify(&token, BODY, NOW - 10).unwrap();
    assert!(verifier.verify(&token, BODY, NOW - 11).is_err());
}

#[test]
fn a_webhook_without_nbf_verifies_but_one_without_exp_does_not() {
    let verifier = WebhookVerifier::new(keys());
    let mut claims = good_claims();
    claims.as_object_mut().unwrap().remove("nbf");
    verifier.verify(&webhook_token(&claims), BODY, NOW).unwrap();
    let mut claims = good_claims();
    claims.as_object_mut().unwrap().remove("exp");
    assert!(verifier.verify(&webhook_token(&claims), BODY, NOW).is_err());
}

#[test]
fn every_tampered_webhook_is_refused() {
    let verifier = WebhookVerifier::new(keys());
    let good = webhook_token(&good_claims());
    let mut claims = good_claims();
    claims["iss"] = json!("another-key");
    let wrong_iss = webhook_token(&claims);
    let mut claims = good_claims();
    claims.as_object_mut().unwrap().remove("sha256");
    let no_sha = webhook_token(&claims);
    let mut claims = good_claims();
    claims["sha256"] = json!(body_sha(b"another body"));
    let wrong_sha = webhook_token(&claims);
    let wrong_secret = sign(
        &json!({"alg": "HS256", "typ": "JWT"}),
        &good_claims(),
        "another-secret-0123456789abcdef-0123",
    );
    let alg_none = {
        let h = Base64UrlUnpadded::encode_string(br#"{"alg":"none","typ":"JWT"}"#);
        let c = Base64UrlUnpadded::encode_string(good_claims().to_string().as_bytes());
        format!("{h}.{c}.")
    };
    let mut tampered_body = BODY.to_vec();
    tampered_body.push(b' ');

    for (name, token, body) in [
        ("empty", String::new(), BODY),
        ("not a jwt", "abc".to_owned(), BODY),
        ("wrong iss", wrong_iss, BODY),
        ("no sha256", no_sha, BODY),
        ("wrong sha256", wrong_sha, BODY),
        ("wrong secret", wrong_secret, BODY),
        ("alg none", alg_none, BODY),
        (
            "one byte added to the body",
            good.clone(),
            tampered_body.as_slice(),
        ),
    ] {
        assert!(
            verifier.verify(&token, body, NOW).is_err(),
            "{name} verified"
        );
    }
}
