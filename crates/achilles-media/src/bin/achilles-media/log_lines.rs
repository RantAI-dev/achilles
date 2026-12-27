//! One JSON object per log line, with the fields `ts`, `level` and `msg` first, as
//! docs/conventions.md asks.
//!
//! The API server has a richer writer, which also collects the fields of spans. That one belongs
//! to its crate, and this process has no spans.

use std::io::Write;
use std::time::SystemTime;

use achilles_core::time::format_ts;
use serde_json::{Map, Value};
use tracing::field::{Field, Visit};
use tracing::level_filters::LevelFilter;
use tracing::{Event, Metadata, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::filter::filter_fn;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::layer::{Context, SubscriberExt};

/// Writes the log to stdout.
pub(crate) fn init(level: LevelFilter) -> Result<(), tracing::subscriber::SetGlobalDefaultError> {
    tracing::subscriber::set_global_default(subscriber(level, std::io::stdout))
}

fn subscriber<W>(level: LevelFilter, writer: W) -> impl Subscriber + Send + Sync
where
    W: for<'a> MakeWriter<'a> + Send + Sync + 'static,
{
    let filter = filter_fn(move |meta| is_logged(meta, level)).with_max_level_hint(level);
    tracing_subscriber::registry().with(JsonLines { writer }.with_filter(filter))
}

/// Our own crates write what the level asks for. The libraries below them, the engine too, may
/// name addresses and the content of messages at the lower levels, so they get warnings at most.
fn is_logged(meta: &Metadata<'_>, level: LevelFilter) -> bool {
    let ours = meta.target().starts_with("achilles_");
    let level = if ours {
        level
    } else {
        level.min(LevelFilter::WARN)
    };
    level >= *meta.level()
}

struct JsonLines<W> {
    writer: W,
}

impl<S, W> Layer<S> for JsonLines<W>
where
    S: Subscriber,
    W: for<'a> MakeWriter<'a> + Send + Sync + 'static,
{
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let mut fields = Fields::default();
        event.record(&mut fields);
        let level = event.metadata().level().as_str().to_ascii_lowercase();
        let mut line = String::from("{");
        for (name, value) in [
            ("ts", format_ts(SystemTime::now())),
            ("level", level),
            ("msg", fields.message),
        ] {
            line.push_str(&format!("\"{name}\":{},", Value::from(value)));
        }
        // The rest is an object of its own, whose opening brace is not needed.
        let rest = Value::from(fields.others).to_string();
        let rest = rest.strip_prefix('{').unwrap_or("}");
        if rest == "}" {
            line.pop();
        }
        line.push_str(rest);
        line.push('\n');
        let _ = self.writer.make_writer().write_all(line.as_bytes());
    }
}

#[derive(Default)]
struct Fields {
    message: String,
    others: Map<String, Value>,
}

impl Fields {
    fn put(&mut self, field: &Field, value: Value) {
        if !matches!(field.name(), "ts" | "level" | "msg") {
            self.others.insert(field.name().to_owned(), value);
        }
    }
}

impl Visit for Fields {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            value.clone_into(&mut self.message);
        } else {
            self.put(field, value.into());
        }
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.put(field, value.into());
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.put(field, value.into());
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.put(field, value.into());
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        self.record_str(field, &format!("{value:?}"));
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

    use std::sync::{Arc, Mutex};

    use serde_json::json;

    use super::*;

    #[derive(Clone, Default)]
    struct Lines(Arc<Mutex<Vec<u8>>>);

    impl Write for Lines {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().write(bytes)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn logged(level: LevelFilter, log: impl FnOnce()) -> Vec<String> {
        let lines = Lines::default();
        let writer = lines.clone();
        tracing::subscriber::with_default(subscriber(level, move || writer.clone()), log);
        let bytes = lines.0.lock().unwrap().clone();
        let text = String::from_utf8(bytes).unwrap();
        text.lines().map(ToOwned::to_owned).collect()
    }

    #[test]
    fn a_line_is_one_json_object_that_starts_with_the_time() {
        let lines = logged(LevelFilter::INFO, || {
            tracing::info!(target: "achilles_media", port = 7880_u16, room = ?"a\nb", "running");
            tracing::warn!(target: "achilles_media", "alone");
        });
        let [first, second] = lines.as_slice() else {
            unreachable!("two lines: {lines:?}")
        };
        assert!(first.starts_with(r#"{"ts":""#), "{first}");
        let mut first: Value = serde_json::from_str(first).unwrap();
        first.as_object_mut().unwrap().remove("ts").unwrap();
        let expected = json!({
            "level": "info", "msg": "running", "port": 7880, "room": "\"a\\nb\"",
        });
        assert_eq!(first, expected);
        let second: Value = serde_json::from_str(second).unwrap();
        assert_eq!(second.as_object().unwrap().len(), 3);
    }

    #[test]
    fn a_library_logs_warnings_at_most() {
        let lines = logged(LevelFilter::TRACE, || {
            tracing::debug!(target: "achilles_media::shell", "ours");
            tracing::info!(target: "crabkit_rtc", "theirs");
            tracing::warn!(target: "crabkit_rtc", "a warning of theirs");
        });
        assert_eq!(lines.len(), 2, "{lines:?}");
        let lines = logged(LevelFilter::ERROR, || {
            tracing::warn!(target: "crabkit_rtc", "a warning of theirs");
        });
        assert!(lines.is_empty(), "{lines:?}");
    }
}
