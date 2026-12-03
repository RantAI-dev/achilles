//! Value types crossing the auth service boundary.

use std::fmt;
use std::net::IpAddr;
use std::str::FromStr;
use std::time::Duration;

use uuid::Uuid;

use achilles_core::config::{AuthConfig, WebConfig};

/// The settings `AuthService` needs, derived from the validated process configuration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthSettings {
    /// Where the web app lives; invite and reset links point here.
    pub web_origin: String,
    pub session_ttl: Duration,
    pub session_idle_timeout: Duration,
}

impl AuthSettings {
    #[must_use]
    pub fn from_config(auth: &AuthConfig, web: &WebConfig) -> Self {
        Self {
            web_origin: web.web_origin.clone(),
            session_ttl: auth.session_ttl,
            session_idle_timeout: auth.session_idle_timeout,
        }
    }
}

/// Where a request came from: the client IP for the rate limiter and session rows, and the user
/// agent for the session record.
#[derive(Clone, Debug)]
pub struct ClientInfo {
    pub ip: IpAddr,
    pub user_agent: Option<String>,
}

/// A person's role in one organization.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrgRole {
    Owner,
    Admin,
    Member,
    Guest,
}

impl OrgRole {
    /// The spelling stored in `org_members.role` and sent to clients.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Admin => "admin",
            Self::Member => "member",
            Self::Guest => "guest",
        }
    }
}

impl FromStr for OrgRole {
    type Err = UnknownRole;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        match text {
            "owner" => Ok(Self::Owner),
            "admin" => Ok(Self::Admin),
            "member" => Ok(Self::Member),
            "guest" => Ok(Self::Guest),
            _ => Err(UnknownRole),
        }
    }
}

/// The database's role check makes this unreachable in practice; it exists so `FromStr` can fail.
#[derive(Debug, PartialEq, Eq)]
pub struct UnknownRole;

/// The signed-in person, as `/v1/auth/me` returns them.
#[derive(Debug)]
pub struct MeUser {
    pub id: Uuid,
    pub email: String,
    pub display_name: String,
}

/// The session's organization with the person's role in it.
#[derive(Debug)]
pub struct MeOrganization {
    pub id: Uuid,
    pub name: String,
    pub role: OrgRole,
}

#[derive(Debug)]
pub struct Me {
    pub user: MeUser,
    pub organization: MeOrganization,
}

/// A freshly created session. `Debug` redacts the token: it is the credential.
pub struct NewSession {
    pub token: String,
    pub me: Me,
}

impl fmt::Debug for NewSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NewSession")
            .field("token", &"<redacted>")
            .field("me", &self.me)
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionContext {
    pub session_id: Uuid,
    pub user_id: Uuid,
    pub org_id: Uuid,
    pub org_role: OrgRole,
}

/// An invite to send: creates the invited user, the membership, and the token, then mails the link.
#[derive(Debug)]
pub struct NewInvite {
    pub org_id: Uuid,
    pub email: String,
    pub display_name: String,
    pub role: OrgRole,
    pub invited_by: Option<Uuid>,
}

#[derive(Debug)]
pub struct InviteIssued {
    pub user_id: Uuid,
}

/// An invite written inside the caller's transaction, ready to hand to the mail transport after
/// commit. `Debug` redacts `email` and `link` (which carries the one-time token).
#[derive(Clone)]
pub struct PreparedInvite {
    pub user_id: Uuid,
    pub email: String,
    pub link: String,
}

impl fmt::Debug for PreparedInvite {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PreparedInvite")
            .field("user_id", &self.user_id)
            .field("email", &"<redacted>")
            .field("link", &"<redacted>")
            .finish()
    }
}

/// A password reset token written inside the caller's transaction, ready to deliver after commit.
/// `Debug` redacts `email` and `link` (which carries the one-time token).
#[derive(Clone)]
pub struct PreparedPasswordReset {
    pub user_id: Uuid,
    pub email: String,
    pub link: String,
}

impl fmt::Debug for PreparedPasswordReset {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PreparedPasswordReset")
            .field("user_id", &self.user_id)
            .field("email", &"<redacted>")
            .field("link", &"<redacted>")
            .finish()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::time::Duration;

    use achilles_core::config::{AuthConfig, EmailVerification, SignupMode, WebConfig};

    use super::*;

    #[test]
    fn org_roles_round_trip_through_their_storage_spelling() {
        for (text, role) in [
            ("owner", OrgRole::Owner),
            ("admin", OrgRole::Admin),
            ("member", OrgRole::Member),
            ("guest", OrgRole::Guest),
        ] {
            assert_eq!(role.as_str(), text);
            assert_eq!(text.parse::<OrgRole>(), Ok(role));
        }
        assert!("root".parse::<OrgRole>().is_err());
        assert!("".parse::<OrgRole>().is_err());
    }

    #[test]
    fn settings_come_from_the_config_sections() {
        let auth = AuthConfig {
            signup_mode: SignupMode::InviteOnly,
            email_verification: EmailVerification::Off,
            cookie_secure: true,
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(600),
        };
        let web = WebConfig {
            cors_allowed_origins: vec!["http://a.test".to_owned()],
            web_origin: "http://web.test".to_owned(),
            trusted_proxies: Vec::new(),
        };
        let settings = AuthSettings::from_config(&auth, &web);
        assert_eq!(settings.web_origin, "http://web.test");
        assert_eq!(settings.session_ttl, Duration::from_secs(3600));
        assert_eq!(settings.session_idle_timeout, Duration::from_secs(600));
    }

    #[test]
    fn a_session_debug_output_never_shows_the_token() {
        let user_id = Uuid::now_v7();
        let session = NewSession {
            token: "the-real-43-character-token-aaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
            me: Me {
                user: MeUser {
                    id: user_id,
                    email: "ada@example.test".to_owned(),
                    display_name: "Ada".to_owned(),
                },
                organization: MeOrganization {
                    id: Uuid::now_v7(),
                    name: "Org".to_owned(),
                    role: OrgRole::Member,
                },
            },
        };
        let shown = format!("{session:?}");
        assert!(!shown.contains("the-real-43-character-token"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
        assert!(shown.contains("ada@example.test"), "{shown}");
    }

    #[test]
    fn prepared_tokens_redact_email_and_link_in_debug() {
        let user_id = Uuid::now_v7();
        let invite = PreparedInvite {
            user_id,
            email: "ada@example.test".to_owned(),
            link: "http://web.test/invite/secret-token".to_owned(),
        };
        let invite_debug = format!("{invite:?}");
        assert!(!invite_debug.contains("ada@example.test"), "{invite_debug}");
        assert!(!invite_debug.contains("secret-token"), "{invite_debug}");
        assert!(invite_debug.contains("<redacted>"), "{invite_debug}");
        assert!(
            invite_debug.contains(&user_id.to_string()),
            "{invite_debug}"
        );

        let reset = PreparedPasswordReset {
            user_id,
            email: "ada@example.test".to_owned(),
            link: "http://web.test/reset-password/secret-token".to_owned(),
        };
        let reset_debug = format!("{reset:?}");
        assert!(!reset_debug.contains("ada@example.test"), "{reset_debug}");
        assert!(!reset_debug.contains("secret-token"), "{reset_debug}");
        assert!(reset_debug.contains("<redacted>"), "{reset_debug}");
        assert!(reset_debug.contains(&user_id.to_string()), "{reset_debug}");
    }
}
