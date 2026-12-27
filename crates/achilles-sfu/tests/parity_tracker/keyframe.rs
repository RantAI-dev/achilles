//! Part `keyframelimit`: the requester of a subscribed track and the throttle of a published layer,
//! driven one at a time.

use achilles_sfu::buffer::VideoLayer;
use achilles_sfu::keyframe_request::{
    KeyFrameRequester, KeyFrameRequesterState, KeyFrameWake, LayerLock, PliThrottle,
    PliThrottleConfig, PliThrottleState,
};
use achilles_sfu::videolayerselector::Base;
use serde_json::{Value, json};

use crate::common::values::{flag, int, keys, number};
use crate::common::{Step, unknown};

/// Where Go's clock stands at time 0 of a case: its recorder's bubble starts in the year 2000, and
/// the port takes its time on the same clock as Go's `mono.UnixNano()`. A buffer that never asked
/// holds 0, which on this clock is long ago.
const CLOCK_AT_ZERO: i64 = 946_684_800_000_000_000;

/// The forwarder as the recorder sets it up: a layer in use and a layer asked for, and the option
/// that would have it check by itself switched off.
struct Forwarder(Base);

impl LayerLock for Forwarder {
    fn check_sync(&mut self) -> (bool, i32) {
        self.0.check_sync()
    }

    fn maybe_expire_acquire_grace(&mut self, _now: i64) -> bool {
        false
    }

    fn needs_periodic_sync_check(&mut self) -> bool {
        false
    }
}

pub struct Requester {
    requester: KeyFrameRequester,
    forwarder: Forwarder,
    rtt: u32,
    writable: bool,
}

impl Requester {
    /// The wake-ups due up to and including `now`, each at its own time, and what they asked for.
    fn wake_up_until(&mut self, now: i64) -> Value {
        let mut requests = Vec::new();
        while let Some(at) = self.requester.next_wake_up().filter(|at| *at <= now) {
            let KeyFrameWake {
                send_pli,
                available_layers_changed,
            } = self
                .requester
                .process(at, self.rtt, self.writable, &mut self.forwarder)
                .expect("a wake-up is due");
            assert!(!available_layers_changed);
            if let Some(layer) = send_pli {
                requests.push(json!([at - CLOCK_AT_ZERO, "send_pli", layer, false]));
            }
            assert!(
                self.requester.next_wake_up().is_none_or(|next| next > at),
                "a wake-up at {at} leaves one that is not later"
            );
        }
        assert_eq!(
            self.requester
                .process(now, self.rtt, self.writable, &mut self.forwarder),
            None,
            "nothing is left to do"
        );
        Value::from(requests)
    }
}

enum Object {
    Requester(Box<Requester>),
    Throttle(PliThrottle),
}

pub struct Run {
    /// On Go's clock.
    now: i64,
    object: Object,
}

impl Run {
    pub fn new(init: &Value) -> Self {
        keys(init, &["now", "object", "layer"]);
        let object = match init["object"].as_str() {
            Some("requester") => Object::Requester(Box::new(Requester {
                requester: KeyFrameRequester::new(),
                forwarder: Forwarder(Base::new()),
                rtt: 0,
                writable: false,
            })),
            Some("throttle") => Object::Throttle(PliThrottle::for_layer(
                &PliThrottleConfig::default(),
                number(&init["layer"]),
            )),
            _ => panic!("unknown object {}", init["object"]),
        };
        Self {
            now: CLOCK_AT_ZERO + int(&init["now"]),
            object,
        }
    }

    pub fn call(&mut self, step: &Step<'_>) -> Vec<Value> {
        if let ("advance_to", [now]) = (step.name, step.inputs) {
            let now = CLOCK_AT_ZERO + int(now);
            assert!(now >= self.now, "the time goes back");
            self.now = now;
        }
        match &mut self.object {
            Object::Requester(run) => {
                let mut read = Vec::new();
                match (step.name, step.inputs) {
                    ("advance_to", [_]) => {}
                    ("set_layers", [current, request]) => {
                        let base = &mut run.forwarder.0;
                        base.set_current(VideoLayer {
                            spatial: number(current),
                            temporal: 0,
                        });
                        base.set_request_spatial(number(request));
                        let (locked, layer) = run.forwarder.check_sync();
                        read = vec![json!(locked), json!(layer)];
                    }
                    ("set_writable", [writable]) => run.writable = flag(writable),
                    ("set_rtt", [rtt]) => run.rtt = number(rtt),
                    ("post_event", []) => run.requester.post_event(self.now),
                    _ => unknown(step),
                }
                let mut outputs = vec![run.wake_up_until(self.now)];
                outputs.extend(read);
                outputs
            }
            Object::Throttle(throttle) => match (step.name, step.inputs) {
                ("advance_to", [_]) => vec![],
                ("send_pli", [force]) => {
                    vec![json!(u8::from(throttle.send_pli(flag(force), self.now)))]
                }
                ("restart_stream", []) => {
                    throttle.restart();
                    vec![]
                }
                _ => unknown(step),
            },
        }
    }

    pub fn dump(&mut self) -> Value {
        match &self.object {
            Object::Requester(run) => {
                let KeyFrameRequesterState {
                    next_wake_up,
                    wakeups,
                    closed,
                } = run.requester.debug_state();
                // Go's dump has neither: the timer is Go's own, and no case closes the track
                assert_eq!(next_wake_up, run.requester.next_wake_up());
                assert!(next_wake_up.is_none_or(|at| at > self.now));
                assert!(!closed);
                json!({ "wakeups": wakeups })
            }
            Object::Throttle(throttle) => {
                let PliThrottleState {
                    pli_throttle,
                    last_pli_at,
                } = throttle.debug_state();
                let last_pli_at = (last_pli_at != 0).then(|| last_pli_at - CLOCK_AT_ZERO);
                json!({ "throttle": pli_throttle, "last_pli_at": last_pli_at })
            }
        }
    }
}
