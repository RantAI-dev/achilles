//! The Wave 1 mail transport: invite and reset links go to the server log.
//!
//! That is the whole delivery channel until TE-1 adds real email — which is also why
//! `ACHILLES_AUTH_EMAIL_VERIFICATION=required` refuses to boot.

use std::future::Future;
use std::pin::Pin;

use achilles_core::mail::{MailMessage, MailTransport};

/// Delivers every message as one info log line. The link is the payload; the address is never
/// logged.
#[derive(Debug, Default, Clone, Copy)]
pub struct LogOnly;

impl MailTransport for LogOnly {
    fn send(
        &self,
        message: MailMessage,
    ) -> Pin<Box<dyn Future<Output = Result<(), achilles_core::mail::MailError>> + Send + '_>> {
        tracing::info!(
            mail_kind = message.kind.as_str(),
            link = %message.link,
            "mail delivered to log"
        );
        Box::pin(async { Ok(()) })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::sync::{Arc, Mutex};

    use achilles_core::mail::{MailError, MailKind, MailMessage, MailTransport};
    use tracing::field::{Field, Visit};
    use tracing::{Event, Id, Metadata, Subscriber};

    use super::LogOnly;

    /// A minimal subscriber that captures the fields of every event.
    #[derive(Default, Clone)]
    struct Capture(Arc<Mutex<Vec<Captured>>>);

    /// One captured event: its fields as (name, debug) pairs.
    type Captured = Vec<(String, String)>;

    struct FieldCapture {
        fields: Vec<(String, String)>,
    }

    impl Visit for FieldCapture {
        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            self.fields
                .push((field.name().to_owned(), format!("{value:?}")));
        }
    }

    impl Subscriber for Capture {
        fn enabled(&self, _metadata: &Metadata<'_>) -> bool {
            true
        }

        fn new_span(&self, _span: &tracing::span::Attributes<'_>) -> tracing::Id {
            tracing::Id::from_u64(1)
        }

        fn record(&self, _span: &tracing::Id, _values: &tracing::span::Record<'_>) {}

        fn record_follows_from(&self, _span: &tracing::Id, _follows: &tracing::Id) {}

        fn event(&self, event: &Event<'_>) {
            let mut visitor = FieldCapture { fields: Vec::new() };
            event.record(&mut visitor);
            self.0.lock().unwrap().push(visitor.fields);
        }

        fn enter(&self, _span: &Id) {}
        fn exit(&self, _span: &Id) {}
    }

    fn message(kind: MailKind) -> MailMessage {
        MailMessage {
            kind,
            to: "ada@example.test".to_owned(),
            link: "http://web.test/invite/thetoken".to_owned(),
        }
    }

    #[test]
    fn send_writes_one_line_with_kind_and_link_but_not_the_address() {
        let capture = Capture::default();
        tracing::subscriber::with_default(capture.clone(), || {
            // The log line is written when send is called; the returned future is a no-op.
            let _future = LogOnly.send(message(MailKind::Invite));
        });
        let events = capture.0.lock().unwrap();
        assert_eq!(events.len(), 1, "one log line per message");
        let fields = &events[0];
        let named = |name: &str| {
            fields
                .iter()
                .find(|(field, _)| field == name)
                .map(|(_, value)| value.clone())
        };
        let message = named("message").unwrap_or_default();
        assert!(message.contains("mail delivered to log"), "{message:?}");
        let kind = named("mail_kind").unwrap_or_default();
        assert!(kind.contains("invite"), "{kind:?}");
        let link = named("link").unwrap_or_default();
        assert!(link.contains("http://web.test/invite/thetoken"), "{link:?}");
        let line = format!("{fields:?}");
        assert!(!line.contains("ada@example.test"), "no address in {line}");
    }

    #[test]
    fn reset_messages_name_their_kind() {
        let capture = Capture::default();
        tracing::subscriber::with_default(capture.clone(), || {
            let _future = LogOnly.send(message(MailKind::PasswordReset));
        });
        let events = capture.0.lock().unwrap();
        let fields = &events[0];
        assert!(
            fields
                .iter()
                .any(|(field, value)| field == "mail_kind" && value.contains("password_reset"))
        );
    }

    #[test]
    fn mail_errors_display_without_internal_text_promises() {
        let err = MailError("smtp: 550".to_owned());
        assert!(err.to_string().contains("smtp: 550"));
    }
}
