//! Meeting recording settings (`ACHILLES_LIVEKIT_EGRESS_ENABLED`,
//! `ACHILLES_RECORDING_ORG_QUOTA_BYTES`, `ACHILLES_RECORDING_TEMPLATE_URL`), part of
//! [`crate::config::Config`].

use crate::config::{ConfigError, MediaConfig, S3Config, parse_origin, parse_u64_range};

const VAR_EGRESS_ENABLED: &str = "ACHILLES_LIVEKIT_EGRESS_ENABLED";
const VAR_ORG_QUOTA_BYTES: &str = "ACHILLES_RECORDING_ORG_QUOTA_BYTES";
const VAR_TEMPLATE_URL: &str = "ACHILLES_RECORDING_TEMPLATE_URL";

const TEMPLATE_URL_MAX_BYTES: usize = 2048;
const ORG_QUOTA_BYTES_MIN: u64 = 1;
const ORG_QUOTA_BYTES_MAX: u64 = 10_995_116_277_760;
const DEFAULT_ORG_QUOTA_BYTES: u64 = 53_687_091_200;

/// Validated meeting recording settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RecordingConfig {
    pub egress_enabled: bool,
    pub org_quota_bytes: u64,
}

/// Parses `ACHILLES_LIVEKIT_EGRESS_ENABLED` and `ACHILLES_RECORDING_ORG_QUOTA_BYTES`.
pub(crate) fn parse(
    non_empty: &impl Fn(&str) -> Option<String>,
    media: Option<&MediaConfig>,
    s3: Option<&S3Config>,
) -> Result<RecordingConfig, ConfigError> {
    let egress_enabled = match non_empty(VAR_EGRESS_ENABLED) {
        None => false,
        Some(raw) => match raw.as_str() {
            "true" => true,
            "false" => false,
            _ => {
                return Err(ConfigError::new(
                    VAR_EGRESS_ENABLED,
                    "must be true or false",
                ));
            }
        },
    };

    if egress_enabled {
        match (media.is_some(), s3.is_some()) {
            (false, false) => {
                return Err(ConfigError::new(
                    VAR_EGRESS_ENABLED,
                    "requires a complete media plane and S3 configuration",
                ));
            }
            (false, true) => {
                return Err(ConfigError::new(
                    VAR_EGRESS_ENABLED,
                    "requires a complete media plane",
                ));
            }
            (true, false) => {
                return Err(ConfigError::new(
                    VAR_EGRESS_ENABLED,
                    "requires S3 configuration",
                ));
            }
            (true, true) => {}
        }
    }

    let org_quota_bytes = match non_empty(VAR_ORG_QUOTA_BYTES) {
        Some(raw) => parse_u64_range(
            &raw,
            ORG_QUOTA_BYTES_MIN,
            ORG_QUOTA_BYTES_MAX,
            VAR_ORG_QUOTA_BYTES,
        )?,
        None => DEFAULT_ORG_QUOTA_BYTES,
    };

    Ok(RecordingConfig {
        egress_enabled,
        org_quota_bytes,
    })
}

/// Parses `ACHILLES_RECORDING_TEMPLATE_URL`, the page Egress loads for a recording.
/// Empty means unset. The value is stored as given, after validation.
pub(crate) fn parse_template_url(
    non_empty: &impl Fn(&str) -> Option<String>,
) -> Result<Option<String>, ConfigError> {
    let Some(raw) = non_empty(VAR_TEMPLATE_URL) else {
        return Ok(None);
    };
    validate_template_url(&raw)?;
    Ok(Some(raw))
}

fn validate_template_url(raw: &str) -> Result<(), ConfigError> {
    let invalid = || {
        ConfigError::new(
            VAR_TEMPLATE_URL,
            "must be an absolute http or https URL with a host and no user information, \
             query or fragment",
        )
    };
    if raw.len() > TEMPLATE_URL_MAX_BYTES {
        return Err(ConfigError::new(
            VAR_TEMPLATE_URL,
            "must be at most 2048 bytes",
        ));
    }
    if raw.chars().any(|c| c.is_whitespace() || c.is_control()) || raw.contains(['?', '#']) {
        return Err(invalid());
    }
    let (scheme, rest) = raw.split_once("://").ok_or_else(invalid)?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err(invalid());
    }
    // The path is not part of the origin. parse_origin checks the host, the port and the absence of
    // user information in the authority alone.
    let authority = rest
        .split_once('/')
        .map_or(rest, |(authority, _)| authority);
    parse_origin(&format!("{scheme}://{authority}"), VAR_TEMPLATE_URL).map_err(|_| invalid())?;
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::config::Config;

    const SECRET: &str = "a-livekit-secret-of-at-least-32-bytes";

    const LIVEKIT: [(&str, &str); 3] = [
        ("ACHILLES_LIVEKIT_URL", "http://livekit:7880"),
        ("ACHILLES_LIVEKIT_API_KEY", "APIstagingkey"),
        ("ACHILLES_LIVEKIT_API_SECRET", SECRET),
    ];

    const S3: [(&str, &str); 4] = [
        ("ACHILLES_S3_ENDPOINT", "http://seaweedfs:8333"),
        ("ACHILLES_S3_BUCKET", "achilles-local"),
        ("ACHILLES_S3_ACCESS_KEY_ID", "access-key"),
        ("ACHILLES_S3_SECRET_ACCESS_KEY", "secret-key"),
    ];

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
    fn defaults_and_empty_values() {
        let cfg = load(&[]).unwrap();
        assert!(!cfg.recording.egress_enabled);
        assert_eq!(cfg.recording.org_quota_bytes, 53_687_091_200);

        let empty = load(&[
            ("ACHILLES_LIVEKIT_EGRESS_ENABLED", ""),
            ("ACHILLES_RECORDING_ORG_QUOTA_BYTES", ""),
        ])
        .unwrap();
        assert!(!empty.recording.egress_enabled);
        assert_eq!(empty.recording.org_quota_bytes, 53_687_091_200);

        let false_explicit = load(&[("ACHILLES_LIVEKIT_EGRESS_ENABLED", "false")]).unwrap();
        assert!(!false_explicit.recording.egress_enabled);
    }

    #[test]
    fn egress_enabled_true_with_media_and_s3_succeeds() {
        let mut livekit_and_s3 = Vec::new();
        livekit_and_s3.extend_from_slice(&LIVEKIT);
        livekit_and_s3.extend_from_slice(&S3);
        livekit_and_s3.push(("ACHILLES_LIVEKIT_EGRESS_ENABLED", "true"));

        let cfg = load(&livekit_and_s3).unwrap();
        assert!(cfg.recording.egress_enabled);
        assert_eq!(cfg.recording.org_quota_bytes, 53_687_091_200);

        let mut noop_and_s3 = Vec::new();
        noop_and_s3.extend_from_slice(&S3);
        noop_and_s3.push(("ACHILLES_ENV", "test"));
        noop_and_s3.push(("ACHILLES_MEDIA_PLANE", "noop"));
        noop_and_s3.push(("ACHILLES_LIVEKIT_EGRESS_ENABLED", "true"));

        let cfg = load(&noop_and_s3).unwrap();
        assert!(cfg.recording.egress_enabled);
    }

    #[test]
    fn egress_enabled_true_without_media_or_s3_fails_naming_missing_parts() {
        let err = load(&[("ACHILLES_LIVEKIT_EGRESS_ENABLED", "true")]).unwrap_err();
        assert_eq!(err.variable(), VAR_EGRESS_ENABLED);
        let msg = err.to_string();
        assert!(msg.contains("media"), "{msg}");
        assert!(msg.contains("S3"), "{msg}");

        let mut only_media = LIVEKIT.to_vec();
        only_media.push(("ACHILLES_LIVEKIT_EGRESS_ENABLED", "true"));
        let err = load(&only_media).unwrap_err();
        assert_eq!(err.variable(), VAR_EGRESS_ENABLED);
        assert!(err.to_string().contains("S3"), "{err}");

        let mut partial_media_and_s3 = S3.to_vec();
        partial_media_and_s3.push(("ACHILLES_LIVEKIT_URL", "http://livekit:7880"));
        partial_media_and_s3.push(("ACHILLES_LIVEKIT_EGRESS_ENABLED", "true"));
        let err = load(&partial_media_and_s3).unwrap_err();
        assert_eq!(err.variable(), VAR_EGRESS_ENABLED);
        assert!(err.to_string().contains("media"), "{err}");

        let mut only_s3 = S3.to_vec();
        only_s3.push(("ACHILLES_LIVEKIT_EGRESS_ENABLED", "true"));
        let err = load(&only_s3).unwrap_err();
        assert_eq!(err.variable(), VAR_EGRESS_ENABLED);
        assert!(err.to_string().contains("media"), "{err}");
    }

    #[test]
    fn egress_enabled_rejects_bad_values() {
        for bad in ["yes", "1", "0", "TRUE", "False", "on"] {
            let err = load(&[("ACHILLES_LIVEKIT_EGRESS_ENABLED", bad)]).unwrap_err();
            assert_eq!(err.variable(), VAR_EGRESS_ENABLED);
            assert!(!err.to_string().contains(bad));
        }
    }

    #[test]
    fn org_quota_bytes_enforces_bounds_and_numeric_parsing() {
        let low = load(&[("ACHILLES_RECORDING_ORG_QUOTA_BYTES", "1")]).unwrap();
        assert_eq!(low.recording.org_quota_bytes, 1);

        let high = load(&[("ACHILLES_RECORDING_ORG_QUOTA_BYTES", "10995116277760")]).unwrap();
        assert_eq!(high.recording.org_quota_bytes, 10_995_116_277_760);

        for bad in ["0", "10995116277761", "not-a-number", "-1", "10.5"] {
            let err = load(&[("ACHILLES_RECORDING_ORG_QUOTA_BYTES", bad)]).unwrap_err();
            assert_eq!(err.variable(), VAR_ORG_QUOTA_BYTES, "input: {bad}");
            assert!(!err.to_string().contains(bad));
        }
    }

    #[test]
    fn template_url_unset_and_empty_mean_none() {
        assert_eq!(load(&[]).unwrap().recording_template_url, None);
        let empty = load(&[("ACHILLES_RECORDING_TEMPLATE_URL", "")]).unwrap();
        assert_eq!(empty.recording_template_url, None);
    }

    #[test]
    fn template_url_accepts_absolute_http_and_https_within_the_limit() {
        for valid in [
            "http://web:8080/recording-template.html",
            "https://meet.example.com/recording-template.html",
            "http://host.docker.internal:5174/recording-template.html",
            "http://[::1]:8080/recording-template.html",
            "HTTPS://Meet.Example.com/recording-template.html",
            "http://web:8080",
        ] {
            let cfg = load(&[("ACHILLES_RECORDING_TEMPLATE_URL", valid)]).unwrap();
            assert_eq!(
                cfg.recording_template_url.as_deref(),
                Some(valid),
                "input: {valid}"
            );
        }

        let at_limit = format!(
            "http://web:8080/{}",
            "a".repeat(2048 - "http://web:8080/".len())
        );
        assert_eq!(at_limit.len(), 2048);
        let cfg = load(&[("ACHILLES_RECORDING_TEMPLATE_URL", at_limit.as_str())]).unwrap();
        assert_eq!(
            cfg.recording_template_url.as_deref(),
            Some(at_limit.as_str())
        );
    }

    #[test]
    fn template_url_rejects_each_invalid_shape_and_names_only_the_variable() {
        let too_long = format!(
            "http://web:8080/{}",
            "a".repeat(2049 - "http://web:8080/".len())
        );
        assert_eq!(too_long.len(), 2049);
        let assert_rejected = |bad: &str| {
            let err = load(&[("ACHILLES_RECORDING_TEMPLATE_URL", bad)]).unwrap_err();
            assert_eq!(err.variable(), VAR_TEMPLATE_URL, "input: {bad}");
            assert!(
                !err.to_string().contains(bad),
                "the value is echoed for {bad}"
            );
        };
        for bad in [
            "ftp://x/",
            "recording-template.html",
            "/recording-template.html",
            "http:///recording-template.html",
            "https://",
            "http://web:8080/r.html?a=1",
            "http://web:8080/r.html#x",
            "http://u:p@web:8080/r.html",
            "http://web:0/r.html",
            "https://web:65536/r.html",
            "http://web:8080/r .html",
            "http://web:8080/r\n.html",
        ] {
            assert_rejected(bad);
        }
        assert_rejected(&too_long);
    }
}
