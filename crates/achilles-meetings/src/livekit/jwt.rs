//! HS256 JWT signing for LiveKit join tokens and server-side Twirp RPCs.

use achilles_core::config::LiveKitKeys;
use base64ct::{Base64UrlUnpadded, Encoding};
use hmac::{Hmac, KeyInit, Mac};
use serde::Serialize;
use sha2_011::Sha256;

use crate::{JoinGrant, JoinToken, MediaError};

const TOKEN_TTL_SECS: i64 = 60;

#[derive(Serialize)]
struct JwtHeader {
    alg: &'static str,
    typ: &'static str,
}

#[derive(Serialize)]
struct JoinVideoGrant<'a> {
    room: &'a str,
    #[serde(rename = "roomJoin")]
    room_join: bool,
    #[serde(rename = "canPublish")]
    can_publish: bool,
    #[serde(rename = "canSubscribe")]
    can_subscribe: bool,
    #[serde(rename = "canPublishData")]
    can_publish_data: bool,
}

#[derive(Serialize)]
struct JoinClaims<'a> {
    iss: &'a str,
    sub: &'a str,
    name: &'a str,
    metadata: &'a str,
    nbf: i64,
    exp: i64,
    video: JoinVideoGrant<'a>,
}

#[derive(Serialize)]
struct ServerClaims<'a> {
    iss: &'a str,
    nbf: i64,
    exp: i64,
    video: &'a serde_json::Value,
}

pub(crate) fn issue_join_token(
    keys: &LiveKitKeys,
    room: &str,
    grant: &JoinGrant,
    now_secs: i64,
) -> Result<JoinToken, MediaError> {
    let exp = now_secs + TOKEN_TTL_SECS;
    let claims = JoinClaims {
        iss: &keys.api_key,
        sub: &grant.identity,
        name: &grant.name,
        metadata: &grant.metadata,
        nbf: now_secs,
        exp,
        video: JoinVideoGrant {
            room,
            room_join: true,
            can_publish: true,
            can_subscribe: true,
            can_publish_data: true,
        },
    };
    let token = sign_hs256(&claims, &keys.api_secret)?;
    Ok(JoinToken {
        token,
        expires_at_secs: exp,
    })
}

pub(crate) fn issue_server_token(
    keys: &LiveKitKeys,
    video: &serde_json::Value,
    now_secs: i64,
) -> Result<String, MediaError> {
    let claims = ServerClaims {
        iss: &keys.api_key,
        nbf: now_secs,
        exp: now_secs + TOKEN_TTL_SECS,
        video,
    };
    sign_hs256(&claims, &keys.api_secret)
}

fn sign_hs256<T: Serialize>(claims: &T, secret: &str) -> Result<String, MediaError> {
    let header_json = serde_json::to_vec(&JwtHeader {
        alg: "HS256",
        typ: "JWT",
    })
    .map_err(|err| MediaError::Transport(format!("jwt header serialize: {err}")))?;
    let claims_json = serde_json::to_vec(claims)
        .map_err(|err| MediaError::Transport(format!("jwt claims serialize: {err}")))?;

    let header_b64 = Base64UrlUnpadded::encode_string(&header_json);
    let claims_b64 = Base64UrlUnpadded::encode_string(&claims_json);
    let signing_input = format!("{header_b64}.{claims_b64}");

    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .map_err(|err| MediaError::Transport(format!("hmac init: {err}")))?;
    mac.update(signing_input.as_bytes());
    let sig_b64 = Base64UrlUnpadded::encode_string(&mac.finalize().into_bytes());

    Ok(format!("{signing_input}.{sig_b64}"))
}
