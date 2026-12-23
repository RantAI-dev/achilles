//! S3 and blob settings (`ACHILLES_S3_*`, `ACHILLES_BLOB_*`), part of [`crate::config::Config`].

use std::fmt;
use std::time::Duration;

use crate::config::{ConfigError, WebConfig, host_and_port, parse_origin, parse_u64_range};

const VAR_ENDPOINT: &str = "ACHILLES_S3_ENDPOINT";
const VAR_BUCKET: &str = "ACHILLES_S3_BUCKET";
const VAR_ACCESS_KEY_ID: &str = "ACHILLES_S3_ACCESS_KEY_ID";
const VAR_SECRET_ACCESS_KEY: &str = "ACHILLES_S3_SECRET_ACCESS_KEY";
const VAR_PUBLIC_ENDPOINT: &str = "ACHILLES_S3_PUBLIC_ENDPOINT";
const VAR_REGION: &str = "ACHILLES_S3_REGION";
const VAR_TIMEOUT_MS: &str = "ACHILLES_S3_TIMEOUT_MS";
const VAR_UPLOAD_TTL: &str = "ACHILLES_BLOB_UPLOAD_TTL_SECONDS";
const VAR_DOWNLOAD_TTL: &str = "ACHILLES_BLOB_DOWNLOAD_TTL_SECONDS";
const VAR_MAX_SIZE: &str = "ACHILLES_BLOB_MAX_SIZE_BYTES";
const VAR_MULTIPART_MAX_SIZE: &str = "ACHILLES_BLOB_MULTIPART_MAX_SIZE_BYTES";
const VAR_MEDIA_DOWNLOAD_TTL: &str = "ACHILLES_BLOB_MEDIA_DOWNLOAD_TTL_SECONDS";

const DEFAULT_REGION: &str = "us-east-1";
const TIMEOUT_MS_MIN: u64 = 500;
const TIMEOUT_MS_MAX: u64 = 120_000;
const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const UPLOAD_TTL_MIN: u64 = 60;
const UPLOAD_TTL_MAX: u64 = 3_600;
const DEFAULT_UPLOAD_TTL_SECONDS: u64 = 900;
const DOWNLOAD_TTL_MIN: u64 = 30;
const DOWNLOAD_TTL_MAX: u64 = 3_600;
const DEFAULT_DOWNLOAD_TTL_SECONDS: u64 = 300;
const MAX_SIZE_BYTES_MIN: u64 = 1;
const MAX_SIZE_BYTES_MAX: u64 = 104_857_600;
const DEFAULT_MAX_SIZE_BYTES: u64 = 26_214_400;
const MULTIPART_MAX_SIZE_MIN: u64 = 16_777_216;
const MULTIPART_MAX_SIZE_MAX: u64 = 4_294_967_296;
const DEFAULT_MULTIPART_MAX_SIZE: u64 = 1_073_741_824;
const MEDIA_DOWNLOAD_TTL_MIN: u64 = 30;
const MEDIA_DOWNLOAD_TTL_MAX: u64 = 900;

/// Validated S3 settings. Present only when the four required variables are set.
#[derive(Clone, PartialEq, Eq)]
pub struct S3Config {
    /// Origin the server itself calls, for example `http://seaweedfs:8333`.
    pub endpoint: String,
    /// Origin presigned URLs name, the one browsers reach. Never the web origin.
    pub public_endpoint: String,
    pub bucket: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    /// Deadline for the whole S3 sequence of one complete (HEAD, COPY, streamed GET). Best-effort
    /// deletes have their own limit of at most 2 s.
    pub timeout: Duration,
    pub upload_ttl: Duration,
    pub download_ttl: Duration,
    pub max_size_bytes: u64,
}

impl fmt::Debug for S3Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3Config")
            .field("endpoint", &self.endpoint)
            .field("public_endpoint", &self.public_endpoint)
            .field("bucket", &self.bucket)
            .field("region", &self.region)
            .field("access_key_id", &"<redacted>")
            .field("secret_access_key", &"<redacted>")
            .field("timeout", &self.timeout)
            .field("upload_ttl", &self.upload_ttl)
            .field("download_ttl", &self.download_ttl)
            .field("max_size_bytes", &self.max_size_bytes)
            .finish()
    }
}

/// Settings for files too large for one request. Present exactly when [`S3Config`] is; kept apart
/// from it because tests build `S3Config` field by field.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LargeFileConfig {
    pub multipart_max_size_bytes: u64,
    /// How long a link to play a Drive or shared video or audio file stays valid. `None` follows
    /// [`S3Config::download_ttl`], so a short link time set there keeps holding for media.
    pub media_download_ttl: Option<Duration>,
}

impl Default for LargeFileConfig {
    fn default() -> Self {
        Self {
            multipart_max_size_bytes: DEFAULT_MULTIPART_MAX_SIZE,
            media_download_ttl: None,
        }
    }
}

/// Parses the [`LargeFileConfig`] variables. [`parse`] refuses them when S3 is not configured.
pub(crate) fn parse_large_files(
    non_empty: &impl Fn(&str) -> Option<String>,
) -> Result<LargeFileConfig, ConfigError> {
    let mut config = LargeFileConfig::default();
    if let Some(raw) = non_empty(VAR_MULTIPART_MAX_SIZE) {
        config.multipart_max_size_bytes = parse_u64_range(
            &raw,
            MULTIPART_MAX_SIZE_MIN,
            MULTIPART_MAX_SIZE_MAX,
            VAR_MULTIPART_MAX_SIZE,
        )?;
    }
    if let Some(raw) = non_empty(VAR_MEDIA_DOWNLOAD_TTL) {
        config.media_download_ttl = Some(Duration::from_secs(parse_u64_range(
            &raw,
            MEDIA_DOWNLOAD_TTL_MIN,
            MEDIA_DOWNLOAD_TTL_MAX,
            VAR_MEDIA_DOWNLOAD_TTL,
        )?));
    }
    Ok(config)
}

/// Parses `ACHILLES_S3_*` and `ACHILLES_BLOB_*` settings.
pub(crate) fn parse(
    non_empty: &impl Fn(&str) -> Option<String>,
    web: &WebConfig,
) -> Result<Option<S3Config>, ConfigError> {
    let endpoint_raw = non_empty(VAR_ENDPOINT);
    let bucket_raw = non_empty(VAR_BUCKET);
    let access_key_raw = non_empty(VAR_ACCESS_KEY_ID);
    let secret_key_raw = non_empty(VAR_SECRET_ACCESS_KEY);

    if endpoint_raw.is_none()
        && bucket_raw.is_none()
        && access_key_raw.is_none()
        && secret_key_raw.is_none()
    {
        for var in [
            VAR_PUBLIC_ENDPOINT,
            VAR_REGION,
            VAR_TIMEOUT_MS,
            VAR_UPLOAD_TTL,
            VAR_DOWNLOAD_TTL,
            VAR_MAX_SIZE,
            VAR_MULTIPART_MAX_SIZE,
            VAR_MEDIA_DOWNLOAD_TTL,
        ] {
            if non_empty(var).is_some() {
                return Err(ConfigError::new(
                    var,
                    "cannot be set unless all required S3 variables are set",
                ));
            }
        }
        return Ok(None);
    }

    let Some(endpoint_raw) = endpoint_raw else {
        return Err(ConfigError::new(
            VAR_ENDPOINT,
            "is required when S3 is configured",
        ));
    };
    let Some(bucket) = bucket_raw else {
        return Err(ConfigError::new(
            VAR_BUCKET,
            "is required when S3 is configured",
        ));
    };
    let Some(access_key_id) = access_key_raw else {
        return Err(ConfigError::new(
            VAR_ACCESS_KEY_ID,
            "is required when S3 is configured",
        ));
    };
    let Some(secret_access_key) = secret_key_raw else {
        return Err(ConfigError::new(
            VAR_SECRET_ACCESS_KEY,
            "is required when S3 is configured",
        ));
    };

    let endpoint = parse_s3_origin(&endpoint_raw, VAR_ENDPOINT)?;
    validate_bucket(&bucket)?;
    validate_credential(&access_key_id, VAR_ACCESS_KEY_ID)?;
    validate_credential(&secret_access_key, VAR_SECRET_ACCESS_KEY)?;

    let public_endpoint = match non_empty(VAR_PUBLIC_ENDPOINT) {
        Some(raw) => parse_s3_origin(&raw, VAR_PUBLIC_ENDPOINT)?,
        None => endpoint.clone(),
    };

    if public_endpoint == strip_default_port(&web.web_origin)
        || web
            .cors_allowed_origins
            .iter()
            .any(|origin| public_endpoint == strip_default_port(origin))
    {
        return Err(ConfigError::new(
            VAR_PUBLIC_ENDPOINT,
            "must differ from ACHILLES_WEB_ORIGIN and ACHILLES_CORS_ALLOWED_ORIGINS",
        ));
    }

    let region = match non_empty(VAR_REGION) {
        Some(raw) => {
            validate_region(&raw)?;
            raw
        }
        None => DEFAULT_REGION.to_owned(),
    };

    let timeout_ms = match non_empty(VAR_TIMEOUT_MS) {
        Some(raw) => parse_u64_range(&raw, TIMEOUT_MS_MIN, TIMEOUT_MS_MAX, VAR_TIMEOUT_MS)?,
        None => DEFAULT_TIMEOUT_MS,
    };
    let upload_ttl_seconds = match non_empty(VAR_UPLOAD_TTL) {
        Some(raw) => parse_u64_range(&raw, UPLOAD_TTL_MIN, UPLOAD_TTL_MAX, VAR_UPLOAD_TTL)?,
        None => DEFAULT_UPLOAD_TTL_SECONDS,
    };
    let download_ttl_seconds = match non_empty(VAR_DOWNLOAD_TTL) {
        Some(raw) => parse_u64_range(&raw, DOWNLOAD_TTL_MIN, DOWNLOAD_TTL_MAX, VAR_DOWNLOAD_TTL)?,
        None => DEFAULT_DOWNLOAD_TTL_SECONDS,
    };
    let max_size_bytes = match non_empty(VAR_MAX_SIZE) {
        Some(raw) => parse_u64_range(&raw, MAX_SIZE_BYTES_MIN, MAX_SIZE_BYTES_MAX, VAR_MAX_SIZE)?,
        None => DEFAULT_MAX_SIZE_BYTES,
    };

    Ok(Some(S3Config {
        endpoint,
        public_endpoint,
        bucket,
        region,
        access_key_id,
        secret_access_key,
        timeout: Duration::from_millis(timeout_ms),
        upload_ttl: Duration::from_secs(upload_ttl_seconds),
        download_ttl: Duration::from_secs(download_ttl_seconds),
        max_size_bytes,
    }))
}

fn parse_s3_origin(raw: &str, variable: &'static str) -> Result<String, ConfigError> {
    let origin = parse_origin(raw, variable)?;
    Ok(strip_default_port(&origin))
}

fn strip_default_port(origin: &str) -> String {
    if let Some(rest) = origin.strip_prefix("http://") {
        if let Some((host, Some(port))) = host_and_port(rest)
            && port.parse::<u16>().ok() == Some(80)
        {
            return format!("http://{host}");
        }
    } else if let Some(rest) = origin.strip_prefix("https://")
        && let Some((host, Some(port))) = host_and_port(rest)
        && port.parse::<u16>().ok() == Some(443)
    {
        return format!("https://{host}");
    }
    origin.to_owned()
}

fn validate_bucket(raw: &str) -> Result<(), ConfigError> {
    let bytes = raw.as_bytes();
    let is_alnum = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let valid = (3..=63).contains(&bytes.len())
        && bytes.first().is_some_and(is_alnum)
        && bytes.last().is_some_and(is_alnum)
        && bytes
            .iter()
            .all(|b| is_alnum(b) || *b == b'.' || *b == b'-');
    if !valid {
        return Err(ConfigError::new(
            VAR_BUCKET,
            "must be 3 to 63 lowercase letters, digits, dots or hyphens, starting and ending with a letter or digit",
        ));
    }
    Ok(())
}

fn validate_region(raw: &str) -> Result<(), ConfigError> {
    let bytes = raw.as_bytes();
    let valid = (1..=32).contains(&bytes.len())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-');
    if !valid {
        return Err(ConfigError::new(
            VAR_REGION,
            "must be 1 to 32 lowercase letters, digits or hyphens",
        ));
    }
    Ok(())
}

fn validate_credential(raw: &str, variable: &'static str) -> Result<(), ConfigError> {
    let bytes = raw.as_bytes();
    let valid = (1..=256).contains(&bytes.len()) && bytes.iter().all(|b| (0x21..=0x7E).contains(b));
    if !valid {
        return Err(ConfigError::new(
            variable,
            "must be 1 to 256 printable ASCII characters without whitespace",
        ));
    }
    Ok(())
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
    fn strip_default_port_handles_ipv6_and_mismatched_scheme_ports() {
        assert_eq!(strip_default_port("http://[::1]:80"), "http://[::1]");
        assert_eq!(strip_default_port("https://[::1]:443"), "https://[::1]");
        assert_eq!(
            strip_default_port("http://s3.example.com:443"),
            "http://s3.example.com:443"
        );
        assert_eq!(
            strip_default_port("https://s3.example.com:80"),
            "https://s3.example.com:80"
        );
    }

    #[test]
    fn empty_s3_strings_are_treated_as_unset() {
        let config = load(&[
            ("ACHILLES_S3_ENDPOINT", ""),
            ("ACHILLES_S3_BUCKET", ""),
            ("ACHILLES_S3_REGION", ""),
        ])
        .unwrap();
        assert!(config.s3.is_none());
    }

    #[test]
    fn partial_required_reports_first_missing_in_spec_order() {
        let err = load(&[
            ("ACHILLES_S3_ENDPOINT", "http://seaweedfs:8333"),
            ("ACHILLES_S3_SECRET_ACCESS_KEY", "secret"),
        ])
        .unwrap_err();
        assert_eq!(err.variable(), "ACHILLES_S3_BUCKET");

        let err = load(&[
            ("ACHILLES_S3_ENDPOINT", "http://seaweedfs:8333"),
            ("ACHILLES_S3_BUCKET", "achilles-local"),
            ("ACHILLES_S3_SECRET_ACCESS_KEY", "secret"),
        ])
        .unwrap_err();
        assert_eq!(err.variable(), "ACHILLES_S3_ACCESS_KEY_ID");
    }
}
