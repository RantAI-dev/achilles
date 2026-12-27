#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use serde_json::{Value, json};

use super::*;
use crate::KeyError;

const ID: &str = "design-key";
const SECRET: &str = "a-test-secret-with-more-than-32-bytes";
const NOW: i64 = 1_766_570_400;

/// A token made by another program, with `NOW` as its start and a life of 60 seconds.
const FOREIGN: [&str; 3] = [
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "eyJpc3MiOiJkZXNpZ24ta2V5Iiwic3ViIjoidXNlci0xNCIsIm5hbWUiOiJSaW5hIEhhcnRvbm8iLCJtZXRhZGF0YSI6\
     IntcIm1lZXRpbmdJZFwiOlwibS03XCJ9IiwibmJmIjoxNzY2NTcwNDAwLCJleHAiOjE3NjY1NzA0NjAsInZpZGVvIjp7\
     InJvb20iOiJkZXNpZ24tcmV2aWV3Iiwicm9vbUpvaW4iOnRydWUsImNhblB1Ymxpc2giOnRydWUsImNhblN1YnNjcmli\
     ZSI6dHJ1ZSwiY2FuUHVibGlzaERhdGEiOnRydWV9fQ",
    "aVvF94sU0goTxK92SdOlbpm764kJv94BubV-GZcFVWE",
];

fn key() -> Key {
    Key::new(ID, SECRET).unwrap()
}

fn keys() -> Keys {
    Keys::from(key())
}

fn valid() -> Validity {
    Validity {
        not_before: NOW,
        expires_at: NOW + 60,
    }
}

fn claims() -> Value {
    json!({
        "iss": ID, "sub": "user-14", "nbf": NOW, "exp": NOW + 60,
        "video": { "room": "design-review", "roomJoin": true },
    })
}

/// Signs any header and any claims, so that only the content can be the reason of a refusal.
fn signed(header: &str, claims: &str) -> String {
    let header = Base64UrlUnpadded::encode_string(header.as_bytes());
    let claims = Base64UrlUnpadded::encode_string(claims.as_bytes());
    let signed = format!("{header}.{claims}");
    let tag = Base64UrlUnpadded::encode_string(&key().tag(signed.as_bytes()));
    format!("{signed}.{tag}")
}

const HEADER: &str = r#"{"alg":"HS256","typ":"JWT"}"#;

fn refused(token: &str) -> TokenError {
    keys().verify(token, NOW).expect_err("a refusal")
}

fn with(name: &str, value: Value) -> String {
    let mut claims = claims();
    claims[name] = value;
    signed(HEADER, &claims.to_string())
}

#[test]
fn a_token_of_another_program_is_read_in_full() {
    let verified = keys().verify(&FOREIGN.join("."), NOW + 30).unwrap();
    assert_eq!(verified.issuer, ID);
    assert_eq!(verified.validity, valid());
    let grants = verified.grants;
    assert_eq!(grants.identity, "user-14");
    assert_eq!(grants.name, "Rina Hartono");
    assert_eq!(grants.metadata, r#"{"meetingId":"m-7"}"#);
    let video = grants.video.unwrap();
    assert!(video.room_join && !video.room_admin);
    assert_eq!(video.room, "design-review");
    assert_eq!(
        (
            video.can_publish,
            video.can_subscribe,
            video.can_publish_data
        ),
        (Some(true), Some(true), Some(true))
    );
}

#[test]
fn a_signed_token_grants_what_was_put_in() {
    let grants = Grants {
        identity: "user-14".into(),
        name: "Rina Hartono".into(),
        metadata: "{}".into(),
        kind: "standard".into(),
        attributes: [("role".to_owned(), "host".to_owned())].into(),
        video: Some(VideoGrant {
            room_create: true,
            room_list: true,
            room_record: true,
            room_admin: true,
            room_join: true,
            room: "design-review".into(),
            can_publish: Some(false),
            can_subscribe: Some(true),
            can_publish_data: Some(false),
            can_publish_sources: vec!["camera".into(), "screen_share".into()],
            can_update_own_metadata: Some(true),
            can_subscribe_metrics: Some(true),
            hidden: true,
            recorder: true,
            agent: true,
        }),
        sha256: "c29tZSBoYXNo".into(),
    };
    let token = key().sign(grants.clone(), valid()).unwrap();
    assert!(keys().verify(&token, NOW).unwrap().grants == grants);
}

#[test]
fn the_rights_have_the_names_of_the_protocol() {
    let video = VideoGrant {
        room_join: true,
        can_publish_sources: vec!["camera".into()],
        can_update_own_metadata: Some(true),
        can_publish_data: Some(true),
        ..Default::default()
    };
    assert_eq!(
        serde_json::to_value(video).unwrap(),
        json!({
            "roomJoin": true, "canPublishSources": ["camera"],
            "canUpdateOwnMetadata": true, "canPublishData": true,
        })
    );
}

#[test]
fn a_changed_token_is_refused() {
    let token = key().sign(Grants::default(), valid()).unwrap();
    assert!(keys().verify(&token, NOW).is_ok());

    let [header, _, tag] = FOREIGN;
    let mut more = claims();
    more["video"]["roomAdmin"] = json!(true);
    let more = Base64UrlUnpadded::encode_string(more.to_string().as_bytes());
    assert_eq!(
        refused(&format!("{header}.{more}.{tag}")),
        TokenError::Signature
    );
    // The signature of a different length, and none at all.
    let short = &tag[..tag.len() - 3];
    for tag in [short, ""] {
        let token = format!("{}.{}.{tag}", FOREIGN[0], FOREIGN[1]);
        assert_eq!(refused(&token), TokenError::Signature);
    }
}

#[test]
fn another_key_and_an_unknown_issuer_are_the_same_refusal() {
    let same_id = Key::new(ID, "another-secret-with-more-than-32-bytes").unwrap();
    let same_secret = Key::new("other-key", SECRET).unwrap();
    for key in [same_id, same_secret] {
        let token = key.sign(Grants::default(), valid()).unwrap();
        assert_eq!(refused(&token), TokenError::Signature);
    }
}

#[test]
fn each_known_key_is_accepted_by_its_own_id() {
    let next = Key::new("next-key", "the-next-secret-with-more-than-32-bytes").unwrap();
    let both = keys().with(next.clone());
    for key in [key(), next.clone()] {
        let token = key.sign(Grants::default(), valid()).unwrap();
        assert_eq!(both.verify(&token, NOW).unwrap().issuer, key.id());
    }
    // The same id again replaces the secret.
    let replaced = both.with(Key::new("next-key", SECRET).unwrap());
    let token = next.sign(Grants::default(), valid()).unwrap();
    let answer = replaced.verify(&token, NOW);
    assert_eq!(answer.expect_err("a refusal"), TokenError::Signature);
}

#[test]
fn only_a_header_that_names_the_one_algorithm_is_read() {
    let claims = claims().to_string();
    assert!(keys().verify(&signed(HEADER, &claims), NOW).is_ok());
    for header in [
        r#"{"alg":"none"}"#,
        r#"{"alg":"None","typ":"JWT"}"#,
        r#"{"alg":"hs256"}"#,
        r#"{"alg":"HS512"}"#,
        r#"{"alg":"RS256"}"#,
        r#"{"typ":"JWT"}"#,
        r#"{"alg":null}"#,
        r#"{"alg":["HS256"]}"#,
        r#"{"alg":"none","alg":"HS256"}"#,
        r#"{"alg":"HS256","crit":["exp"]}"#,
        r#"{"alg":"HS256","crit":null}"#,
    ] {
        assert_eq!(
            refused(&signed(header, &claims)),
            TokenError::Malformed,
            "{header}"
        );
    }
    // Without a signature, as `none` is meant to be used.
    let header = Base64UrlUnpadded::encode_string(br#"{"alg":"none"}"#);
    let claims = Base64UrlUnpadded::encode_string(claims.as_bytes());
    assert_eq!(
        refused(&format!("{header}.{claims}.")),
        TokenError::Malformed
    );
}

#[test]
fn the_time_is_checked_with_a_small_leeway_at_both_ends() {
    let token = key().sign(Grants::default(), valid()).unwrap();
    let at = |now| keys().verify(&token, now).err();
    assert_eq!(at(NOW - LEEWAY_SECS - 1), Some(TokenError::NotYetValid));
    assert_eq!(at(NOW - LEEWAY_SECS), None);
    assert_eq!(at(NOW + 60 + LEEWAY_SECS - 1), None);
    assert_eq!(at(NOW + 60 + LEEWAY_SECS), Some(TokenError::Expired));
    // A clock at either end of its range is no special case.
    assert_eq!(at(i64::MIN), Some(TokenError::NotYetValid));
    assert_eq!(at(i64::MAX), Some(TokenError::Expired));
}

#[test]
fn both_times_are_needed_as_whole_seconds_in_order() {
    for name in ["exp", "nbf"] {
        for value in [
            json!(null),
            json!("1766570400"),
            json!(1_766_570_400.5),
            json!(true),
            json!(-1),
            json!(NOW * 1000),
            json!(u64::MAX),
            json!(1e30),
        ] {
            assert_eq!(
                refused(&with(name, value.clone())),
                TokenError::Malformed,
                "{name} {value}"
            );
        }
        let mut claims = claims();
        claims.as_object_mut().unwrap().remove(name);
        let token = signed(HEADER, &claims.to_string());
        assert_eq!(refused(&token), TokenError::Malformed, "{name} missing");
    }
    // It ends in the moment it starts.
    assert_eq!(refused(&with("exp", json!(NOW))), TokenError::Malformed);
}

#[test]
fn a_claim_that_is_there_twice_is_refused() {
    let twice = format!(
        r#"{{"iss":"{ID}","nbf":{NOW},"exp":{},"sub":"user-14","sub":"user-15"}}"#,
        NOW + 60
    );
    assert_eq!(refused(&signed(HEADER, &twice)), TokenError::Malformed);
}

#[test]
fn unknown_claims_grant_nothing_and_do_no_harm() {
    let token = with("sip", json!({ "admin": true }));
    let grants = keys().verify(&token, NOW).unwrap().grants;
    assert_eq!(grants.identity, "user-14");
}

#[test]
fn what_is_no_token_is_malformed() {
    let [header, claims, tag] = FOREIGN;
    let too_long = "a".repeat(MAX_TOKEN_BYTES + 1);
    for text in [
        "",
        ".",
        "..",
        "...",
        "not a token",
        header,
        &format!("{header}.{claims}"),
        &format!("{header}.{claims}.{tag}."),
        &format!("{header}.{claims}.{tag}="),
        &format!("{header}.{claims}. {tag}"),
        &format!("{header}.%%%.{tag}"),
        &signed(HEADER, "[]"),
        &signed(HEADER, "{"),
        &signed("{", "{}"),
        &too_long,
    ] {
        assert_eq!(refused(text), TokenError::Malformed, "{text:.40}");
    }
}

#[test]
fn a_token_that_no_check_would_pass_is_not_made() {
    let grants = Grants {
        metadata: "m".repeat(MAX_TOKEN_BYTES),
        ..Default::default()
    };
    assert_eq!(key().sign(grants, valid()), Err(SignError::TooLong));
    for (not_before, expires_at) in [(NOW, NOW), (NOW, NOW - 1), (-1, NOW), (0, i64::MAX)] {
        let validity = Validity {
            not_before,
            expires_at,
        };
        assert_eq!(
            key().sign(Grants::default(), validity),
            Err(SignError::Validity)
        );
    }
}

#[test]
fn a_key_that_is_short_or_unprintable_is_refused() {
    assert!(Key::new("k", &"s".repeat(32)).is_ok());
    let short = "s".repeat(31);
    let broken = format!("{SECRET}\n");
    for (id, secret, why) in [
        ("", SECRET, KeyError::Id),
        ("two words", SECRET, KeyError::Id),
        ("kunci-é", SECRET, KeyError::Id),
        (ID, "", KeyError::Secret),
        (ID, short.as_str(), KeyError::Secret),
        (ID, broken.as_str(), KeyError::Secret),
    ] {
        assert_eq!(Key::new(id, secret).expect_err("a refusal"), why);
    }
}

#[test]
fn no_debug_output_or_error_shows_a_key_a_token_or_a_claim() {
    let grants = Grants {
        identity: "user-14".into(),
        name: "Rina Hartono".into(),
        metadata: "meeting-7".into(),
        video: Some(VideoGrant {
            room: "design-review".into(),
            ..Default::default()
        }),
        ..Default::default()
    };
    let video = grants.video.clone().unwrap();
    let token = key().sign(grants.clone(), valid()).unwrap();
    let verified = keys().verify(&token, NOW).unwrap();
    let mut shown = format!("{:?} {:?} {verified:?} {grants:?} {video:?}", key(), keys());
    let refusals = [
        with("name", json!(["Rina Hartono"])),
        with("exp", json!("Rina Hartono")),
        token.replacen('.', ".x", 1),
    ];
    for token in refusals {
        let error = refused(&token);
        shown.push_str(&format!("{error} {error:?}"));
    }
    let bad_key = Key::new(ID, "short-secret").expect_err("a refusal");
    shown.push_str(&format!("{bad_key} {bad_key:?}"));
    for private in [
        ID,
        SECRET,
        "short-secret",
        "user-14",
        "Rina",
        "meeting-7",
        "design-review",
        &token,
    ] {
        assert!(!shown.contains(private), "{private} in {shown}");
    }
}
