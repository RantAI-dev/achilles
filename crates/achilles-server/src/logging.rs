use std::io::Write;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_core::config::LogLevel;
use serde::ser::{SerializeMap, Serializer as _};
use serde_json::{Number, Value};
use tracing::field::{Field, Visit};
use tracing::level_filters::LevelFilter;
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::layer::{Context, SubscriberExt};

/// Converts `LogLevel` into a `tracing` `LevelFilter`.
#[must_use]
pub const fn level_filter(level: LogLevel) -> LevelFilter {
    match level {
        LogLevel::Trace => LevelFilter::TRACE,
        LogLevel::Debug => LevelFilter::DEBUG,
        LogLevel::Info => LevelFilter::INFO,
        LogLevel::Warn => LevelFilter::WARN,
        LogLevel::Error => LevelFilter::ERROR,
    }
}

/// Formats `time` as UTC `YYYY-MM-DDTHH:MM:SS.mmmZ`, truncating sub-millisecond precision.
#[must_use]
pub fn format_ts(time: SystemTime) -> String {
    let elapsed = time.duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
    let total_secs = elapsed.as_secs();
    let millis = elapsed.subsec_millis();

    let days = i64::try_from(total_secs / 86_400).unwrap_or(i64::MAX);
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

// Howard Hinnant's civil-from-days algorithm avoids pulling a datetime crate into core/server.
const fn civil_from_days(days_since_unix_epoch: i64) -> (i64, i64, i64) {
    let z = days_since_unix_epoch.saturating_add(719_468);
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

/// Builds a flat JSON line subscriber writing to `writer` at `level`.
pub fn subscriber<W>(level: LevelFilter, writer: W) -> impl Subscriber + Send + Sync + 'static
where
    W: for<'a> MakeWriter<'a> + Send + Sync + 'static,
{
    tracing_subscriber::registry()
        .with(level)
        .with(JsonLogLayer { writer })
}

/// Installs the global JSON log subscriber writing to stdout.
pub fn init(level: LevelFilter) -> Result<(), tracing::subscriber::SetGlobalDefaultError> {
    tracing::subscriber::set_global_default(subscriber(level, std::io::stdout))
}

struct JsonLogLayer<W> {
    writer: W,
}

impl<S, W> Layer<S> for JsonLogLayer<W>
where
    S: Subscriber,
    W: for<'a> MakeWriter<'a> + Send + Sync + 'static,
{
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let ts = format_ts(SystemTime::now());
        let level = match *event.metadata().level() {
            Level::TRACE => "trace",
            Level::DEBUG => "debug",
            Level::INFO => "info",
            Level::WARN => "warn",
            Level::ERROR => "error",
        };

        let mut visitor = FieldVisitor::default();
        event.record(&mut visitor);
        // Library events (sqlx at debug) carry no message; the target keeps `msg` a fixed string.
        if visitor.msg.is_empty() {
            event.metadata().target().clone_into(&mut visitor.msg);
        }

        let mut buf = Vec::with_capacity(256);
        // Serialize directly via SerializeMap so ts, level, msg always appear first without preserve_order.
        let serialize_ok = {
            let mut serializer = serde_json::Serializer::new(&mut buf);
            serializer
                .serialize_map(None)
                .and_then(|mut map| {
                    map.serialize_entry("ts", &ts)?;
                    map.serialize_entry("level", level)?;
                    map.serialize_entry("msg", &visitor.msg)?;
                    for (key, value) in &visitor.fields {
                        map.serialize_entry(key, value)?;
                    }
                    map.end()
                })
                .is_ok()
        };

        if serialize_ok {
            buf.push(b'\n');
            let _ = self.writer.make_writer().write_all(&buf);
        }
    }
}

#[derive(Default)]
struct FieldVisitor {
    msg: String,
    fields: Vec<(&'static str, Value)>,
}

impl FieldVisitor {
    fn push(&mut self, field: &Field, value: Value) {
        let name = field.name();
        if matches!(name, "ts" | "level" | "msg") {
            return;
        }
        self.fields.push((name, value));
    }
}

impl Visit for FieldVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.msg = value.to_owned();
        } else {
            self.push(field, Value::String(value.to_owned()));
        }
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.push(field, Value::from(value));
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.push(field, Value::from(value));
    }

    fn record_i128(&mut self, field: &Field, value: i128) {
        if let Ok(n) = i64::try_from(value) {
            self.push(field, Value::from(n));
        } else {
            self.push(field, Value::String(value.to_string()));
        }
    }

    fn record_u128(&mut self, field: &Field, value: u128) {
        if let Ok(n) = u64::try_from(value) {
            self.push(field, Value::from(n));
        } else {
            self.push(field, Value::String(value.to_string()));
        }
    }

    fn record_f64(&mut self, field: &Field, value: f64) {
        let val = Number::from_f64(value).map_or(Value::Null, Value::Number);
        self.push(field, val);
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.push(field, Value::Bool(value));
    }

    fn record_error(&mut self, field: &Field, value: &(dyn std::error::Error + 'static)) {
        self.push(field, Value::String(value.to_string()));
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        let formatted = format!("{value:?}");
        if field.name() == "message" {
            self.msg = formatted;
        } else {
            self.push(field, Value::String(formatted));
        }
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tracing::instrument::WithSubscriber;

    use super::*;

    #[derive(Clone, Default)]
    struct Sink(Arc<Mutex<Vec<u8>>>);

    struct SinkWriter(Arc<Mutex<Vec<u8>>>);

    impl Write for SinkWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn format_ts_truncates_sub_millis_and_clamps_pre_epoch() {
        assert_eq!(
            format_ts(UNIX_EPOCH + Duration::from_nanos(999_999)),
            "1970-01-01T00:00:00.000Z"
        );
        assert_eq!(
            format_ts(UNIX_EPOCH - Duration::from_secs(10)),
            "1970-01-01T00:00:00.000Z"
        );
        // 2100 is not a leap year (400-year rule)
        assert_eq!(
            format_ts(UNIX_EPOCH + Duration::from_secs(4_107_542_400)),
            "2100-03-01T00:00:00.000Z"
        );
    }

    #[test]
    fn level_filter_maps_every_variant_and_drops_below_threshold() {
        assert_eq!(level_filter(LogLevel::Trace), LevelFilter::TRACE);
        assert_eq!(level_filter(LogLevel::Debug), LevelFilter::DEBUG);
        assert_eq!(level_filter(LogLevel::Info), LevelFilter::INFO);
        assert_eq!(level_filter(LogLevel::Warn), LevelFilter::WARN);
        assert_eq!(level_filter(LogLevel::Error), LevelFilter::ERROR);

        let sink = Sink::default();
        let writer = sink.0.clone();
        let sub = subscriber(LevelFilter::WARN, move || SinkWriter(writer.clone()));
        tracing::subscriber::with_default(sub, || {
            tracing::info!(ignored = true, "should not appear");
            tracing::warn!(count = 42u64, ok = true, "kept");
        });

        let text = String::from_utf8(sink.0.lock().unwrap().clone()).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 1);
        let parsed: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(parsed["level"], "warn");
        assert_eq!(parsed["msg"], "kept");
        assert_eq!(parsed["count"], 42);
        assert_eq!(parsed["ok"], true);
    }

    #[test]
    fn event_without_message_uses_its_target_as_msg() {
        let sink = Sink::default();
        let writer = sink.0.clone();
        let sub = subscriber(LevelFilter::DEBUG, move || SinkWriter(writer.clone()));
        tracing::subscriber::with_default(sub, || {
            tracing::debug!(target: "sqlx::query", summary = "SELECT 1");
        });
        let text = String::from_utf8(sink.0.lock().unwrap().clone()).unwrap();
        let parsed: Value = serde_json::from_str(text.trim_end()).unwrap();
        assert_eq!(parsed["msg"], "sqlx::query");
        assert_eq!(parsed["summary"], "SELECT 1");
    }

    #[tokio::test]
    async fn async_events_preserve_ts_level_msg_order() {
        let sink = Sink::default();
        let writer = sink.0.clone();
        let sub = subscriber(LevelFilter::INFO, move || SinkWriter(writer.clone()));
        async {
            tracing::info!(host = "127.0.0.1", port = 8080u16, "server started");
        }
        .with_subscriber(sub)
        .await;

        let text = String::from_utf8(sink.0.lock().unwrap().clone()).unwrap();
        assert!(text.starts_with("{\"ts\":"));
        let ts_idx = text.find("\"ts\":").unwrap();
        let level_idx = text.find("\"level\":").unwrap();
        let msg_idx = text.find("\"msg\":").unwrap();
        assert!(ts_idx < level_idx && level_idx < msg_idx);
    }
}
