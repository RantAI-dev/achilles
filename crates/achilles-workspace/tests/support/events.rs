//! Capturing `tracing` events in PostgreSQL tests, shared by the test binaries that
//! assert on emitted metrics.
//!
//! A thread-local default (`set_default`) is not enough: a callsite's interest is
//! one process-wide cached value, rebuilt from the registering thread's own default,
//! so a sibling test thread that first dispatches an event while another test's
//! recorder is installed caches `never` for that callsite and the recorder then
//! sees nothing (after W4-49). The one global subscriber below is every thread's
//! fallback, so registration anywhere reads the same interest; events are routed
//! to the sink of the thread that installed it, so parallel sibling tests never
//! enter each other's counts. Installs assume the current-thread test runtime, so
//! the walked code runs on the installing thread.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::ThreadId;

use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::layer::Context;
use tracing_subscriber::layer::SubscriberExt;

/// One event as the test saw it: its level and its fields as text.
#[derive(Debug)]
pub struct Recorded {
    pub level: Level,
    pub fields: Vec<(String, String)>,
}

impl Recorded {
    pub fn field(&self, name: &str) -> Option<String> {
        self.fields
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    }
}

/// The sink of each installing thread, behind the one global subscriber.
struct EventLog {
    sinks: Mutex<HashMap<ThreadId, Arc<Mutex<Vec<Recorded>>>>>,
}

fn event_log() -> &'static EventLog {
    static LOG: OnceLock<Arc<EventLog>> = OnceLock::new();
    LOG.get_or_init(|| {
        let log = Arc::new(EventLog {
            sinks: Mutex::new(HashMap::new()),
        });
        let recorder = Recorder(Arc::clone(&log));
        // Another global subscriber would leave every recording empty, so fail here instead.
        tracing::subscriber::set_global_default(tracing_subscriber::registry().with(recorder))
            .expect("the event recorder is the only global subscriber of this test binary");
        log
    })
}

/// Clears the installing thread's event sink on drop.
pub struct EventsGuard(Arc<Mutex<Vec<Recorded>>>);

impl Drop for EventsGuard {
    fn drop(&mut self) {
        let mut sinks = event_log().sinks.lock().unwrap();
        let thread_id = std::thread::current().id();
        if sinks
            .get(&thread_id)
            .is_some_and(|sink| Arc::ptr_eq(sink, &self.0))
        {
            sinks.remove(&thread_id);
        }
    }
}

/// The events one thread recorded while its guard from [`Events::install`] was alive.
#[derive(Clone, Default)]
pub struct Events(Arc<Mutex<Vec<Recorded>>>);

impl Events {
    /// Records this thread's events until the returned guard drops.
    pub fn install(&self) -> EventsGuard {
        let mut sinks = event_log().sinks.lock().unwrap();
        sinks.insert(std::thread::current().id(), Arc::clone(&self.0));
        EventsGuard(Arc::clone(&self.0))
    }

    /// Every event recorded so far, in order.
    pub fn recorded(&self) -> Vec<Recorded> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .map(|event| Recorded {
                level: event.level,
                fields: event.fields.clone(),
            })
            .collect()
    }
}

/// Copies each event into the sink of the thread that emitted it, if that thread
/// installed one.
struct Recorder(Arc<EventLog>);

impl<S: Subscriber> Layer<S> for Recorder {
    fn on_event(&self, event: &Event<'_>, _context: Context<'_, S>) {
        let sink = {
            let sinks = self.0.sinks.lock().unwrap();
            sinks.get(&std::thread::current().id()).cloned()
        };
        if let Some(sink) = sink {
            let mut collected = Collected(Vec::new());
            event.record(&mut collected);
            sink.lock().unwrap().push(Recorded {
                level: *event.metadata().level(),
                fields: collected.0,
            });
        }
    }
}

struct Collected(Vec<(String, String)>);

impl Visit for Collected {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.0.push((field.name().to_owned(), value.to_owned()));
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.0.push((field.name().to_owned(), format!("{value:?}")));
    }
}
