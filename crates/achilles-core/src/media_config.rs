//! LiveKit and media-plane settings (`ACHILLES_MEDIA_PLANE`, `ACHILLES_LIVEKIT_*`), part of
//! [`crate::config::Config`].

use std::fmt;

use crate::app_env::AppEnv;
use crate::config::{ConfigError, WebConfig, host_and_port};

const VAR_MEDIA_PLANE: &str = "ACHILLES_MEDIA_PLANE";
const VAR_URL: &str = "ACHILLES_LIVEKIT_URL";
const VAR_API_KEY: &str = "ACHILLES_LIVEKIT_API_KEY";
const VAR_API_SECRET: &str = "ACHILLES_LIVEKIT_API_SECRET";
const VAR_PUBLIC_URL: &str = "ACHILLES_LIVEKIT_PUBLIC_URL";

const MIN_SECRET_BYTES: usize = 32;

/// Which media-plane adapter the server uses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MediaPlaneMode {
    LiveKit,
    Noop,
}

/// LiveKit API key and secret, with redacted `Debug` output.
#[derive(Clone, PartialEq, Eq)]
pub struct LiveKitKeys {
    pub api_key: String,
    pub api_secret: String,
}

impl fmt::Debug for LiveKitKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LiveKitKeys")
            .field("api_key", &self.api_key)
            .field("api_secret", &"<redacted>")
            .finish()
    }
}

/// Validated media-plane settings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MediaConfig {
    pub mode: MediaPlaneMode,
    pub url: Option<String>,
    pub keys: Option<LiveKitKeys>,
    pub public_url: String,
}

pub(crate) struct ParsedMediaConfig {
    pub media: Option<MediaConfig>,
    pub media_incomplete: Vec<&'static str>,
}

/// Parses `ACHILLES_MEDIA_PLANE` and `ACHILLES_LIVEKIT_*` settings.
pub(crate) fn parse(
    non_empty: &impl Fn(&str) -> Option<String>,
    web: &WebConfig,
    env: AppEnv,
) -> Result<ParsedMediaConfig, ConfigError> {
    let mode = match non_empty(VAR_MEDIA_PLANE) {
        None => MediaPlaneMode::LiveKit,
        Some(raw) => match raw.as_str() {
            "livekit" => MediaPlaneMode::LiveKit,
            "noop" => MediaPlaneMode::Noop,
            _ => {
                return Err(ConfigError::new(VAR_MEDIA_PLANE, "must be livekit or noop"));
            }
        },
    };

    if mode == MediaPlaneMode::Noop && !matches!(env, AppEnv::Development | AppEnv::Test) {
        return Err(ConfigError::new(
            VAR_MEDIA_PLANE,
            "noop is allowed only when ACHILLES_ENV is development or test",
        ));
    }

    let url = match non_empty(VAR_URL) {
        Some(raw) => Some(crate::config::parse_origin(&raw, VAR_URL)?),
        None => None,
    };
    let api_key = match non_empty(VAR_API_KEY) {
        Some(raw) => {
            validate_api_key(&raw)?;
            Some(raw)
        }
        None => None,
    };
    let api_secret = match non_empty(VAR_API_SECRET) {
        Some(raw) => {
            validate_api_secret(&raw)?;
            Some(raw)
        }
        None => None,
    };
    let public_url = match non_empty(VAR_PUBLIC_URL) {
        Some(raw) => parse_ws_origin(&raw, VAR_PUBLIC_URL)?,
        None => derive_ws_origin(&web.web_origin),
    };

    match mode {
        MediaPlaneMode::LiveKit => {
            let mut missing = Vec::new();
            if url.is_none() {
                missing.push(VAR_URL);
            }
            if api_key.is_none() {
                missing.push(VAR_API_KEY);
            }
            if api_secret.is_none() {
                missing.push(VAR_API_SECRET);
            }

            if !missing.is_empty() {
                // None of the three set means media is intentionally off; some set means
                // half-configured staging, which fails closed (503) and reports what is missing.
                let media_incomplete = if missing.len() == 3 {
                    Vec::new()
                } else {
                    missing
                };
                return Ok(ParsedMediaConfig {
                    media: None,
                    media_incomplete,
                });
            }

            let (Some(api_key), Some(api_secret)) = (api_key, api_secret) else {
                unreachable!("checked above");
            };

            Ok(ParsedMediaConfig {
                media: Some(MediaConfig {
                    mode: MediaPlaneMode::LiveKit,
                    url,
                    keys: Some(LiveKitKeys {
                        api_key,
                        api_secret,
                    }),
                    public_url,
                }),
                media_incomplete: Vec::new(),
            })
        }
        MediaPlaneMode::Noop => {
            let keys = match (api_key, api_secret) {
                (Some(api_key), Some(api_secret)) => Some(LiveKitKeys {
                    api_key,
                    api_secret,
                }),
                (None, None) => None,
                (Some(_), None) => {
                    return Err(ConfigError::new(
                        VAR_API_SECRET,
                        "is required when ACHILLES_LIVEKIT_API_KEY is set",
                    ));
                }
                (None, Some(_)) => {
                    return Err(ConfigError::new(
                        VAR_API_KEY,
                        "is required when ACHILLES_LIVEKIT_API_SECRET is set",
                    ));
                }
            };

            Ok(ParsedMediaConfig {
                media: Some(MediaConfig {
                    mode: MediaPlaneMode::Noop,
                    url,
                    keys,
                    public_url,
                }),
                media_incomplete: Vec::new(),
            })
        }
    }
}

fn validate_api_key(raw: &str) -> Result<(), ConfigError> {
    let valid = !raw.is_empty() && raw.bytes().all(|b| (0x21..=0x7E).contains(&b));
    if !valid {
        return Err(ConfigError::new(
            VAR_API_KEY,
            "must be printable ASCII without whitespace",
        ));
    }
    Ok(())
}

fn validate_api_secret(raw: &str) -> Result<(), ConfigError> {
    if raw.len() < MIN_SECRET_BYTES || raw.chars().any(char::is_control) {
        return Err(ConfigError::new(
            VAR_API_SECRET,
            "must be at least 32 bytes without control characters",
        ));
    }
    Ok(())
}

fn derive_ws_origin(web_origin: &str) -> String {
    if let Some(rest) = web_origin.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = web_origin.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        web_origin.to_owned()
    }
}

fn parse_ws_origin(raw: &str, variable: &'static str) -> Result<String, ConfigError> {
    let lowered = raw.to_ascii_lowercase();
    let rest = lowered
        .strip_prefix("ws://")
        .or_else(|| lowered.strip_prefix("wss://"))
        .ok_or_else(|| {
            ConfigError::new(variable, "must be a ws:// or wss:// origin without a path")
        })?;

    if rest.is_empty()
        || rest.contains(['/', '?', '#', '@'])
        || rest.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(ConfigError::new(
            variable,
            "must be an origin like wss://meet.example.com with no path",
        ));
    }

    let (host, port) = host_and_port(rest).ok_or_else(|| {
        ConfigError::new(variable, "must be an origin like wss://meet.example.com")
    })?;
    if host.is_empty() {
        return Err(ConfigError::new(variable, "must name a host"));
    }
    if let Some(port) = port {
        let valid = !port.is_empty()
            && port.bytes().all(|b| b.is_ascii_digit())
            && port.parse::<u16>().is_ok_and(|p| p >= 1);
        if !valid {
            return Err(ConfigError::new(
                variable,
                "must use a port between 1 and 65535",
            ));
        }
    }
    Ok(lowered)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::config::Config;
    use std::collections::HashMap;

    fn load(pairs: &[(&str, &str)]) -> Result<Config, ConfigError> {
        let mut map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        map.entry("DATABASE_URL".to_owned())
            .or_insert_with(|| "postgres://u:p@localhost/db".to_owned());
        Config::from_lookup(move |key| map.get(key).cloned())
    }

    #[test]
    fn public_url_rejects_paths_and_bad_ports() {
        for bad in [
            "wss://meet.example.test/rtc",
            "ws://",
            "wss://meet.example.test:0",
            "wss://meet.example.test:70000",
        ] {
            let err = load(&[
                ("ACHILLES_ENV", "test"),
                ("ACHILLES_MEDIA_PLANE", "noop"),
                ("ACHILLES_LIVEKIT_PUBLIC_URL", bad),
            ])
            .unwrap_err();
            assert_eq!(err.variable(), "ACHILLES_LIVEKIT_PUBLIC_URL");
        }
    }

    #[test]
    fn livekit_keys_debug_redacts_secret_and_media_config_debug_redacts_secret() {
        let keys = LiveKitKeys {
            api_key: "key123".to_owned(),
            api_secret: "super-secret-value-at-least-32-bytes".to_owned(),
        };
        let keys_dbg = format!("{keys:?}");
        assert!(keys_dbg.contains("key123"));
        assert!(!keys_dbg.contains("super-secret-value"));

        let cfg = MediaConfig {
            mode: MediaPlaneMode::LiveKit,
            url: Some("http://livekit:7880".to_owned()),
            keys: Some(keys),
            public_url: "ws://localhost:5173".to_owned(),
        };
        let cfg_dbg = format!("{cfg:?}");
        assert!(!cfg_dbg.contains("super-secret-value"));
    }
}
