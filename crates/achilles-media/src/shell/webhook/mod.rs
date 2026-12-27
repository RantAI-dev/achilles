//! Webhooks: what happens in the rooms, told to the API server.
//!
//! - `ledger` knows which rooms and people the API server has been told about. When events were
//!   lost on their way out of the engine, it says what is missing.
//! - `queue` holds what waits, in order for each room, within limits.
//! - `deliver` brings one event of each room at a time, again and again if it has to.
//! - `post` signs one request and sends it.
//!
//! An event keeps its id over all tries, and our API server passes over an id it knows. So an
//! event that arrived although its answer got lost does no harm when it comes again.

mod deliver;
mod ledger;
mod post;
mod queue;

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use achilles_media_token::Key;

pub(super) use self::deliver::Deliverer;
pub(super) use self::ledger::{Ledger, Picture};
use self::post::Target;
use super::Clock;

/// Where webhooks go, and the limits for them.
#[derive(Clone)]
pub struct WebhookConfig {
    target: Target,
    pub limits: WebhookLimits,
}

/// Neither the address nor the key is anybody's business.
impl fmt::Debug for WebhookConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebhookConfig")
            .field("limits", &self.limits)
            .finish_non_exhaustive()
    }
}

impl WebhookConfig {
    /// `None` for an address that is not one of `http` or `https` with a host, or that holds a
    /// user name or a password.
    pub fn new(url: &str, key: Key) -> Option<Self> {
        Some(Self {
            target: Target::new(url, key)?,
            limits: WebhookLimits::default(),
        })
    }

    pub(super) fn start(self, clock: Clock) -> Arc<Deliverer> {
        let target = Arc::new(self.target);
        let post = move |body| {
            let (target, now) = (target.clone(), clock());
            Box::pin(async move { target.send(body, now).await }) as deliver::Sending
        };
        Deliverer::new(Box::new(post), self.limits)
    }
}

/// How long and how often an event is tried, and how many may wait.
#[derive(Debug, Clone)]
pub struct WebhookLimits {
    /// How long one try may take. Our endpoint runs one short transaction.
    pub try_time: Duration,
    /// Tries under way at the same time. Each is a transaction at the API server, and after an
    /// outage every room has something to say at once.
    pub tries_at_once: usize,
    /// The pause after the first failed try. It doubles with each further one, up to
    /// `longest_pause`: short for a request that got lost, and a minute while the API server is
    /// down, so that a thousand rooms make some 17 requests a second.
    pub first_pause: Duration,
    pub longest_pause: Duration,
    /// The longest pause the API server can ask for with `Retry-After`. It asks for one minute
    /// itself. A proxy in between may ask for an hour, and the order of a room would wait for it.
    pub longest_retry_after: Duration,
    /// How long an event is tried.
    ///
    /// A meeting whose end is never told stays open until the API server ends it by itself, after
    /// twelve hours. Until then a late event is worth more than none. After that it says nothing
    /// new. The API server remembers the ids it has seen for a day, which is longer.
    pub keep: Duration,
    /// Events that may wait for one room, and their bytes.
    ///
    /// Somebody who comes with a microphone, a camera and a screen and goes again makes eight. So
    /// 1,000 are 125 people coming and going while the API server is away.
    pub room_events: usize,
    pub room_bytes: usize,
    /// Events that may wait in total, and their bytes. 20,000 are a full server of 1,024 clients
    /// coming and going twice. An event has 1 to 3 KiB.
    pub events: usize,
    pub bytes: usize,
    /// How long a shutdown waits for the events that are left. Our endpoint takes some
    /// milliseconds for one, and the rooms are told side by side.
    pub shutdown: Duration,
    /// The pause between two tries during a shutdown.
    pub last_pause: Duration,
}

impl Default for WebhookLimits {
    fn default() -> Self {
        Self {
            try_time: Duration::from_secs(10),
            tries_at_once: 32,
            first_pause: Duration::from_secs(1),
            longest_pause: Duration::from_secs(60),
            longest_retry_after: Duration::from_secs(5 * 60),
            keep: Duration::from_secs(12 * 60 * 60),
            room_events: 1000,
            room_bytes: 4 << 20,
            events: 20_000,
            bytes: 64 << 20,
            shutdown: Duration::from_secs(5),
            last_pause: Duration::from_millis(500),
        }
    }
}
