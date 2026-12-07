//! The deployment environment named by `ACHILLES_ENV`.

use crate::config::ConfigError;

/// Where the server runs. Test-only routes are mounted only under [`AppEnv::Test`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum AppEnv {
    Development,
    Test,
    Staging,
    /// Unset or empty `ACHILLES_ENV` means production, so a missing variable never opens a test route.
    #[default]
    Production,
}

impl AppEnv {
    /// Parses `ACHILLES_ENV`; `None` (unset or empty) is production.
    pub fn parse(raw: Option<&str>) -> Result<Self, ConfigError> {
        match raw {
            None => Ok(Self::Production),
            Some("development") => Ok(Self::Development),
            Some("test") => Ok(Self::Test),
            Some("staging") => Ok(Self::Staging),
            Some("production") => Ok(Self::Production),
            Some(_) => Err(ConfigError::new(
                "ACHILLES_ENV",
                "must be development, test, staging or production",
            )),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn unset_is_production_and_the_four_names_parse() {
        assert_eq!(AppEnv::parse(None).unwrap(), AppEnv::Production);
        assert_eq!(
            AppEnv::parse(Some("development")).unwrap(),
            AppEnv::Development
        );
        assert_eq!(AppEnv::parse(Some("test")).unwrap(), AppEnv::Test);
        assert_eq!(AppEnv::parse(Some("staging")).unwrap(), AppEnv::Staging);
        assert_eq!(
            AppEnv::parse(Some("production")).unwrap(),
            AppEnv::Production
        );
    }

    #[test]
    fn any_other_value_names_the_variable() {
        for raw in ["Test", "prod", " test"] {
            let err = AppEnv::parse(Some(raw)).unwrap_err();
            assert_eq!(err.variable(), "ACHILLES_ENV");
        }
    }
}
