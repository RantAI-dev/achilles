use std::fmt;
use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;

/// Validated runtime configuration parsed once at startup.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub host: IpAddr,
    pub port: u16,
    pub log_level: LogLevel,
    pub db: DbConfig,
    pub ready_timeout: Duration,
    pub shutdown_timeout: Duration,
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

    const fn new(variable: &'static str, message: &'static str) -> Self {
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

fn parse_u64_range(
    raw: &str,
    min: u64,
    max: u64,
    variable: &'static str,
) -> Result<u64, ConfigError> {
    let val = raw.parse::<u64>().ok().filter(|&v| v >= min && v <= max);
    val.ok_or_else(|| ConfigError::new(variable, "must be an integer within the allowed range"))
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
}
