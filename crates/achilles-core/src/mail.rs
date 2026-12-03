//! Outbound mail as a pure interface: achilles-auth composes the message, an implementation
//! (a log line today, an SMTP worker later) delivers it. Core stays free of any transport crate.

use std::future::Future;
use std::pin::Pin;

use thiserror::Error;

/// What a message is for. The kind decides the route on the web origin.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MailKind {
    Invite,
    PasswordReset,
}

impl MailKind {
    /// The stable name used in log fields.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Invite => "invite",
            Self::PasswordReset => "password_reset",
        }
    }
}

/// One outbound message. `to` is the address as given to the sender; `link` is the full URL the
/// recipient opens. Bodies and subjects belong to the delivery implementation, not here.
#[derive(Clone)]
pub struct MailMessage {
    pub kind: MailKind,
    pub to: String,
    pub link: String,
}

// The link carries a one-time token and `to` is personal data, so Debug prints neither.
impl std::fmt::Debug for MailMessage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MailMessage")
            .field("kind", &self.kind)
            .field("to", &"<redacted>")
            .field("link", &"<redacted>")
            .finish()
    }
}

/// Why a delivery failed. Deliberately a string: only the transport knows its own reasons.
#[derive(Clone, Debug, Error)]
#[error("mail delivery failed: {0}")]
pub struct MailError(pub String);

/// Delivers `MailMessage`s. Boxed future so core needs no async runtime or `async_trait`; `&self`
/// keeps the transport shareable behind an `Arc` on the auth service.
pub trait MailTransport: Send + Sync + 'static {
    fn send(
        &self,
        message: MailMessage,
    ) -> Pin<Box<dyn Future<Output = Result<(), MailError>> + Send + '_>>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_have_stable_log_names() {
        assert_eq!(MailKind::Invite.as_str(), "invite");
        assert_eq!(MailKind::PasswordReset.as_str(), "password_reset");
    }

    #[test]
    fn debug_never_prints_the_link_or_the_address() {
        let message = MailMessage {
            kind: MailKind::Invite,
            to: "ada@example.test".to_owned(),
            link: "http://web.test/invite/t".to_owned(),
        };
        let copy = message.clone();
        assert_eq!(copy.kind, MailKind::Invite);
        let debug = format!("{message:?}");
        assert!(!debug.contains("ada@example.test"), "{debug}");
        assert!(!debug.contains("/invite/t"), "{debug}");
        assert!(debug.contains("Invite"), "{debug}");
    }
}
