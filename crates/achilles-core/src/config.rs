use std::fmt;
use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;

pub use crate::app_env::AppEnv;

/// Validated runtime configuration parsed once at startup.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub host: IpAddr,
    pub port: u16,
    pub log_level: LogLevel,
    pub db: DbConfig,
    pub ready_timeout: Duration,
    pub shutdown_timeout: Duration,
    pub auth: AuthConfig,
    pub web: WebConfig,
    pub ws: WsConfig,
    /// `None` when no `ACHILLES_S3_*` variable is set: blob storage is off.
    pub s3: Option<S3Config>,
    /// Present exactly when `s3` is.
    pub large_files: Option<LargeFileConfig>,
    /// `None` when media is unconfigured or partially configured; see `media_incomplete`.
    pub media: Option<MediaConfig>,
    /// Missing required `ACHILLES_LIVEKIT_*` variables when partially configured.
    pub media_incomplete: Vec<&'static str>,
    /// `ACHILLES_ENV`; production when unset.
    pub env: AppEnv,
    /// Recording feature flag and per-org storage quota.
    pub recording: RecordingConfig,
    /// `ACHILLES_RECORDING_TEMPLATE_URL`: the page Egress loads for a recording. `None` when unset.
    pub recording_template_url: Option<String>,
    /// `ACHILLES_RECORDING_LOG_KEY`, as given: the server decodes it at start. `None` when unset.
    pub recording_log_key: Option<RecordingLogKeyText>,
    /// `ACHILLES_RECORDING_BACKEND`: the recorder of new recordings.
    pub recording_backend: RecordingBackend,
    /// `ACHILLES_WORKSPACE_ORG_QUOTA_BYTES`: the org's Workspace storage quota.
    pub workspace: WorkspaceConfig,
    /// `ACHILLES_CRDT_MAX_FRAME_BYTES`: the document socket frame cap.
    pub crdt: CrdtSettings,
    /// `ACHILLES_OFFICE_MAX_CONCURRENT_JOBS`: parallel Office import/export jobs.
    pub office: OfficeConfig,
}

/// PostgreSQL connection pool configuration with redacted URL debug output.
#[derive(Clone, PartialEq, Eq)]
pub struct DbConfig {
    pub url: String,
    pub max_connections: u32,
    pub acquire_timeout: Duration,
}

impl fmt::Debug for DbConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DbConfig")
            .field("url", &"<redacted>")
            .field("max_connections", &self.max_connections)
            .field("acquire_timeout", &self.acquire_timeout)
            .finish()
    }
}

/// Supported log verbosity thresholds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogLevel {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
}

/// Who may create an account. Wave 1 boots only `InviteOnly`; `Open` needs email delivery.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignupMode {
    InviteOnly,
    Open,
}

/// Whether a new email address must be verified before use. `Required` waits for TE-1.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EmailVerification {
    Off,
    Required,
}

/// Session and password policy settings, named by `ACHILLES_AUTH_*` variables.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthConfig {
    pub signup_mode: SignupMode,
    pub email_verification: EmailVerification,
    pub cookie_secure: bool,
    pub session_ttl: Duration,
    pub session_idle_timeout: Duration,
}

/// Web-origin and proxy settings, named by the `ACHILLES_WEB_*` and `ACHILLES_*_ORIGINS` variables.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebConfig {
    pub cors_allowed_origins: Vec<String>,
    pub web_origin: String,
    pub trusted_proxies: Vec<IpCidr>,
}

/// WebSocket settings, named by `ACHILLES_WS_*` variables.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WsConfig {
    /// Origins allowed to open `/v1/ws`, ASCII-lowercased. Never empty: when
    /// `ACHILLES_WS_ALLOWED_ORIGINS` is unset it is the web origin plus every CORS origin.
    pub allowed_origins: Vec<String>,
}

pub use crate::crdt_config::CrdtSettings;

/// Re-exported so `config` names the whole config surface in one place.
pub use crate::ip_cidr::IpCidr;
pub use crate::media_config::{LiveKitKeys, MediaConfig, MediaPlaneMode};
pub use crate::office_config::OfficeConfig;
pub use crate::recording_config::{RecordingBackend, RecordingConfig, RecordingLogKeyText};
pub use crate::s3_config::{LargeFileConfig, S3Config};
pub use crate::workspace_config::WorkspaceConfig;

/// Session lifetime bounds in seconds: 5 minutes to 90 days.
const SESSION_SECONDS_MIN: u64 = 300;
const SESSION_SECONDS_MAX: u64 = 7_776_000;
const DEFAULT_SESSION_TTL_SECONDS: u64 = 604_800;
const DEFAULT_SESSION_IDLE_SECONDS: u64 = 259_200;
const DEFAULT_WEB_ORIGIN: &str = "http://localhost:5173";

/// Error returned when a configuration variable is missing or invalid.
/// Never carries the raw variable value so secrets cannot leak.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{variable}: {message}")]
pub struct ConfigError {
    variable: &'static str,
    message: &'static str,
}

impl ConfigError {
    /// Name of the failing environment variable.
    #[must_use]
    pub const fn variable(&self) -> &'static str {
        self.variable
    }

    pub(crate) const fn new(variable: &'static str, message: &'static str) -> Self {
        Self { variable, message }
    }
}

impl Config {
    /// Parses configuration from process environment variables.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// Parses configuration using `lookup`, reporting the first invalid variable in spec order.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let non_empty = |key: &str| lookup(key).filter(|val| !val.is_empty());

        let url = non_empty("DATABASE_URL")
            .ok_or_else(|| ConfigError::new("DATABASE_URL", "is required"))?;
        if !url.starts_with("postgres://") && !url.starts_with("postgresql://") {
            return Err(ConfigError::new(
                "DATABASE_URL",
                "must start with postgres:// or postgresql://",
            ));
        }

        let host = match non_empty("ACHILLES_HOST") {
            Some(raw) => raw
                .parse::<IpAddr>()
                .map_err(|_| ConfigError::new("ACHILLES_HOST", "must be a valid IP address"))?,
            None => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
        };

        let port = match non_empty("PORT") {
            Some(raw) => parse_u16_range(&raw, 1, u16::MAX, "PORT")?,
            None => 8080,
        };

        let log_level = match non_empty("LOG_LEVEL") {
            Some(raw) => parse_log_level(&raw)?,
            None => LogLevel::Info,
        };

        let max_connections = match non_empty("ACHILLES_DB_MAX_CONNECTIONS") {
            Some(raw) => parse_u32_range(&raw, 1, 500, "ACHILLES_DB_MAX_CONNECTIONS")?,
            None => 10,
        };

        let acquire_timeout_ms = match non_empty("ACHILLES_DB_ACQUIRE_TIMEOUT_MS") {
            Some(raw) => parse_u64_range(&raw, 100, 60_000, "ACHILLES_DB_ACQUIRE_TIMEOUT_MS")?,
            None => 3_000,
        };

        let ready_timeout_ms = match non_empty("ACHILLES_READY_TIMEOUT_MS") {
            Some(raw) => parse_u64_range(&raw, 100, 30_000, "ACHILLES_READY_TIMEOUT_MS")?,
            None => 2_000,
        };

        let shutdown_timeout_ms = match non_empty("ACHILLES_SHUTDOWN_TIMEOUT_MS") {
            Some(raw) => parse_u64_range(&raw, 500, 120_000, "ACHILLES_SHUTDOWN_TIMEOUT_MS")?,
            None => 10_000,
        };

        // Auth variables, in spec order: the first invalid one wins, and guards 1 and 2 both run
        // right after the email verification variable is parsed.
        let signup_mode = match non_empty("ACHILLES_AUTH_SIGNUP_MODE") {
            Some(raw) => match raw.as_str() {
                "invite_only" => SignupMode::InviteOnly,
                "open" => SignupMode::Open,
                _ => {
                    return Err(ConfigError::new(
                        "ACHILLES_AUTH_SIGNUP_MODE",
                        "must be invite_only or open",
                    ));
                }
            },
            None => SignupMode::InviteOnly,
        };

        let email_verification = match non_empty("ACHILLES_AUTH_EMAIL_VERIFICATION") {
            Some(raw) => match raw.as_str() {
                "off" => EmailVerification::Off,
                "required" => {
                    return Err(ConfigError::new(
                        "ACHILLES_AUTH_EMAIL_VERIFICATION",
                        "required is not available until email delivery exists",
                    ));
                }
                _ => {
                    return Err(ConfigError::new(
                        "ACHILLES_AUTH_EMAIL_VERIFICATION",
                        "must be off or required",
                    ));
                }
            },
            None => EmailVerification::Off,
        };

        if signup_mode == SignupMode::Open && email_verification == EmailVerification::Off {
            return Err(ConfigError::new(
                "ACHILLES_AUTH_SIGNUP_MODE",
                "open signup needs ACHILLES_AUTH_EMAIL_VERIFICATION=required",
            ));
        }

        let cookie_secure = match non_empty("ACHILLES_COOKIE_SECURE") {
            Some(raw) => match raw.as_str() {
                "true" => true,
                "false" => false,
                _ => {
                    return Err(ConfigError::new(
                        "ACHILLES_COOKIE_SECURE",
                        "must be true or false",
                    ));
                }
            },
            None => true,
        };

        let cors_allowed_origins = match non_empty("ACHILLES_CORS_ALLOWED_ORIGINS") {
            Some(raw) => parse_origin_list(&raw, "ACHILLES_CORS_ALLOWED_ORIGINS")?,
            None => Vec::new(),
        };

        let web_origin = match non_empty("ACHILLES_WEB_ORIGIN") {
            Some(raw) => parse_origin(&raw, "ACHILLES_WEB_ORIGIN")?,
            None => DEFAULT_WEB_ORIGIN.to_owned(),
        };

        let ws_allowed_origins = match non_empty("ACHILLES_WS_ALLOWED_ORIGINS") {
            Some(raw) => parse_origin_list(&raw, "ACHILLES_WS_ALLOWED_ORIGINS")?,
            None => std::iter::once(web_origin.clone())
                .chain(cors_allowed_origins.iter().cloned())
                .collect(),
        };

        let trusted_proxies = match non_empty("ACHILLES_TRUSTED_PROXIES") {
            Some(raw) => parse_trusted_proxies(&raw, "ACHILLES_TRUSTED_PROXIES")?,
            None => Vec::new(),
        };

        let session_ttl = Duration::from_secs(match non_empty("ACHILLES_SESSION_TTL_SECONDS") {
            Some(raw) => parse_u64_range(
                &raw,
                SESSION_SECONDS_MIN,
                SESSION_SECONDS_MAX,
                "ACHILLES_SESSION_TTL_SECONDS",
            )?,
            None => DEFAULT_SESSION_TTL_SECONDS,
        });

        let session_idle_timeout =
            Duration::from_secs(match non_empty("ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS") {
                Some(raw) => parse_u64_range(
                    &raw,
                    SESSION_SECONDS_MIN,
                    SESSION_SECONDS_MAX,
                    "ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS",
                )?,
                None => DEFAULT_SESSION_IDLE_SECONDS,
            });

        if session_idle_timeout > session_ttl {
            return Err(ConfigError::new(
                "ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS",
                "must not be greater than the session TTL",
            ));
        }

        let web = WebConfig {
            cors_allowed_origins,
            web_origin,
            trusted_proxies,
        };
        let s3 = crate::s3_config::parse(&non_empty, &web)?;
        let large_files = match s3 {
            Some(_) => Some(crate::s3_config::parse_large_files(&non_empty)?),
            None => None,
        };
        let env = AppEnv::parse(non_empty("ACHILLES_ENV").as_deref())?;
        let parsed_media = crate::media_config::parse(&non_empty, &web, env)?;
        let recording =
            crate::recording_config::parse(&non_empty, parsed_media.media.as_ref(), s3.as_ref())?;
        let recording_template_url = crate::recording_config::parse_template_url(&non_empty)?;
        let recording_log_key = crate::recording_config::parse_log_key(&non_empty);
        let recording_backend = crate::recording_config::parse_backend(
            &non_empty,
            parsed_media.media.as_ref(),
            s3.as_ref(),
            recording_log_key.as_ref(),
        )?;
        let workspace = crate::workspace_config::parse(&non_empty)?;
        let crdt = crate::crdt_config::parse(&non_empty)?;
        let office = crate::office_config::parse(&non_empty)?;

        Ok(Self {
            host,
            port,
            log_level,
            db: DbConfig {
                url,
                max_connections,
                acquire_timeout: Duration::from_millis(acquire_timeout_ms),
            },
            ready_timeout: Duration::from_millis(ready_timeout_ms),
            shutdown_timeout: Duration::from_millis(shutdown_timeout_ms),
            auth: AuthConfig {
                signup_mode,
                email_verification,
                cookie_secure,
                session_ttl,
                session_idle_timeout,
            },
            web,
            ws: WsConfig {
                allowed_origins: ws_allowed_origins,
            },
            s3,
            large_files,
            media: parsed_media.media,
            media_incomplete: parsed_media.media_incomplete,
            env,
            recording,
            recording_template_url,
            recording_log_key,
            recording_backend,
            workspace,
            crdt,
            office,
        })
    }
}

fn parse_log_level(raw: &str) -> Result<LogLevel, ConfigError> {
    match raw {
        "trace" => Ok(LogLevel::Trace),
        "debug" => Ok(LogLevel::Debug),
        "info" => Ok(LogLevel::Info),
        "warn" => Ok(LogLevel::Warn),
        "error" => Ok(LogLevel::Error),
        _ => Err(ConfigError::new(
            "LOG_LEVEL",
            "must be one of trace, debug, info, warn, error",
        )),
    }
}

fn parse_u16_range(
    raw: &str,
    min: u16,
    max: u16,
    variable: &'static str,
) -> Result<u16, ConfigError> {
    let val = raw.parse::<u16>().ok().filter(|&v| v >= min && v <= max);
    val.ok_or_else(|| ConfigError::new(variable, "must be an integer within the allowed range"))
}

fn parse_u32_range(
    raw: &str,
    min: u32,
    max: u32,
    variable: &'static str,
) -> Result<u32, ConfigError> {
    let val = raw.parse::<u32>().ok().filter(|&v| v >= min && v <= max);
    val.ok_or_else(|| ConfigError::new(variable, "must be an integer within the allowed range"))
}

pub(crate) fn parse_u64_range(
    raw: &str,
    min: u64,
    max: u64,
    variable: &'static str,
) -> Result<u64, ConfigError> {
    let val = raw.parse::<u64>().ok().filter(|&v| v >= min && v <= max);
    val.ok_or_else(|| ConfigError::new(variable, "must be an integer within the allowed range"))
}

/// Validates one `scheme://host[:port]` origin and returns it lowercased.
pub(crate) fn parse_origin(raw: &str, variable: &'static str) -> Result<String, ConfigError> {
    let lowered = raw.to_ascii_lowercase();
    let rest = lowered
        .strip_prefix("http://")
        .or_else(|| lowered.strip_prefix("https://"))
        .ok_or_else(|| {
            ConfigError::new(
                variable,
                "must be an http:// or https:// origin without a path",
            )
        })?;

    // Anything after the authority — a path, query, fragment or userinfo — is not an origin.
    // Whitespace and control characters fail here at boot: they can never match a browser's
    // Origin, and a CR or NUL cannot become the header value the CORS layer needs.
    if rest.is_empty()
        || rest.contains(['/', '?', '#', '@'])
        || rest.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(ConfigError::new(
            variable,
            "must be an origin like https://app.example.com with no path",
        ));
    }

    let (host, port) = host_and_port(rest).ok_or_else(|| {
        ConfigError::new(variable, "must be an origin like https://app.example.com")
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

/// Splits `host[:port]`, treating a leading `[...]` as a bracketed IPv6 host.
pub(crate) fn host_and_port(rest: &str) -> Option<(&str, Option<&str>)> {
    if let Some(after_open) = rest.strip_prefix('[') {
        let close = after_open.find(']')?;
        if close == 0 {
            // "[]" names no host.
            return None;
        }
        let host = rest.get(..close + 2)?;
        let tail = after_open.get(close + 1..)?;
        let port = if tail.is_empty() {
            None
        } else {
            Some(tail.strip_prefix(':')?)
        };
        Some((host, port))
    } else {
        match rest.split_once(':') {
            Some((host, port)) => Some((host, Some(port))),
            None => Some((rest, None)),
        }
    }
}

fn parse_origin_list(raw: &str, variable: &'static str) -> Result<Vec<String>, ConfigError> {
    raw.split(',')
        .map(|entry| parse_origin(entry.trim(), variable))
        .collect()
}

fn parse_trusted_proxies(raw: &str, variable: &'static str) -> Result<Vec<IpCidr>, ConfigError> {
    raw.split(',')
        .map(|entry| {
            let entry = entry.trim();
            let invalid =
                || ConfigError::new(variable, "must be a comma-separated list of IPs or CIDRs");
            match entry.split_once('/') {
                Some((addr, prefix)) => {
                    let addr: IpAddr = addr.parse().map_err(|_| invalid())?;
                    let prefix_len: u8 = prefix.parse().map_err(|_| invalid())?;
                    let max = match addr {
                        IpAddr::V4(_) => 32,
                        IpAddr::V6(_) => 128,
                    };
                    if u32::from(prefix_len) > max {
                        return Err(invalid());
                    }
                    Ok(IpCidr { addr, prefix_len })
                }
                None => {
                    let addr: IpAddr = entry.parse().map_err(|_| invalid())?;
                    Ok(IpCidr::host(addr))
                }
            }
        })
        .collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn uppercase_log_level_and_negative_port_are_rejected() {
        let err = Config::from_lookup(|k| match k {
            "DATABASE_URL" => Some("postgres://u:p@localhost/db".to_owned()),
            "LOG_LEVEL" => Some("INFO".to_owned()),
            _ => None,
        })
        .unwrap_err();
        assert_eq!(err.variable(), "LOG_LEVEL");
        assert!(!err.to_string().contains("INFO"));

        let err = Config::from_lookup(|k| match k {
            "DATABASE_URL" => Some("postgres://u:p@localhost/db".to_owned()),
            "PORT" => Some("-1".to_owned()),
            _ => None,
        })
        .unwrap_err();
        assert_eq!(err.variable(), "PORT");
        assert!(!err.to_string().contains("-1"));
    }

    fn lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + use<> {
        let map: std::collections::HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |key: &str| map.get(key).cloned()
    }

    fn load(pairs: &[(&str, &str)]) -> Result<Config, ConfigError> {
        Config::from_lookup(lookup(pairs))
    }

    #[test]
    fn origins_survive_ports_but_not_paths_or_userinfo() {
        assert_eq!(
            parse_origin("HTTPS://App.Example.com:8443", "V").unwrap(),
            "https://app.example.com:8443"
        );
        assert_eq!(
            parse_origin("http://localhost:5173", "V").unwrap(),
            "http://localhost:5173"
        );
        for bad in [
            "",
            "*",
            "null",
            "app.example.com",
            "ftp://a.test",
            "https://",
            "https://a.test/",
            "https://a.test/x",
            "https://a.test?q=1",
            "https://a.test#frag",
            "https://user@a.test",
            "https://a.test:",
            "https://a.test:0",
            "https://a.test:65536",
            "https://a.test:8x",
            // Whitespace or a control character can never match a browser's Origin, and a CR or
            // NUL cannot become a header value, which would switch the CORS layer off.
            "https://a.\rtest",
            "https://a.test\r",
            "https://a.test\0",
            "https://a .test",
            "https://a.test ",
            "https://a.test\t",
        ] {
            assert!(parse_origin(bad, "V").is_err(), "{bad:?} must be rejected");
        }
    }

    #[test]
    fn bracketed_ipv6_origins_parse_with_and_without_ports() {
        assert_eq!(
            parse_origin("http://[::1]:8080", "V").unwrap(),
            "http://[::1]:8080"
        );
        assert_eq!(
            parse_origin("https://[2001:DB8::1]", "V").unwrap(),
            "https://[2001:db8::1]"
        );
        assert!(parse_origin("https://[2001:db8::1", "V").is_err());
        assert!(parse_origin("https://[2001:db8::1]junk", "V").is_err());
        assert!(parse_origin("https://[]", "V").is_err());
    }

    #[test]
    fn origin_lists_reject_empty_segments() {
        assert_eq!(
            parse_origin_list("http://a.test, http://b.test", "V").unwrap(),
            vec!["http://a.test", "http://b.test"]
        );
        for bad in [
            "http://a.test,,http://b.test",
            "http://a.test,",
            ",http://a.test",
        ] {
            assert!(
                parse_origin_list(bad, "V").is_err(),
                "{bad:?} must be rejected"
            );
        }
    }

    #[test]
    fn trusted_proxies_parse_addresses_and_prefixes() {
        let proxies = parse_trusted_proxies("127.0.0.1, 10.0.0.0/8, ::1/128", "V").unwrap();
        assert_eq!(
            proxies,
            vec![
                IpCidr::host("127.0.0.1".parse().unwrap()),
                IpCidr {
                    addr: "10.0.0.0".parse().unwrap(),
                    prefix_len: 8,
                },
                IpCidr {
                    addr: "::1".parse().unwrap(),
                    prefix_len: 128,
                },
            ]
        );
        for bad in [
            "10.0.0.0/33",
            "::1/129",
            "nope",
            "10.0.0.0/",
            "10.0.0.0/-1",
            "10.0.0.0/8/8",
            "10.0.0.0/8,,::1",
            "",
        ] {
            assert!(
                parse_trusted_proxies(bad, "V").is_err(),
                "{bad:?} must be rejected"
            );
        }
    }

    #[test]
    fn auth_and_web_defaults_are_safe() {
        let config = load(&[("DATABASE_URL", "postgres://u:p@localhost/db")]).unwrap();
        assert_eq!(config.auth.signup_mode, SignupMode::InviteOnly);
        assert_eq!(config.auth.email_verification, EmailVerification::Off);
        assert!(config.auth.cookie_secure);
        assert_eq!(config.auth.session_ttl, Duration::from_secs(604_800));
        assert_eq!(
            config.auth.session_idle_timeout,
            Duration::from_secs(259_200)
        );
        assert_eq!(config.web.web_origin, DEFAULT_WEB_ORIGIN);
        assert!(config.web.cors_allowed_origins.is_empty());
        assert!(config.web.trusted_proxies.is_empty());
    }
}
