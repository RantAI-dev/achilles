//! The dump of the estimator from REMB and of its parts.
//!
//! The `config` of each state is what the test passed in and is not in the Go dump.

use achilles_sfu::bwe::CongestionState;
use achilles_sfu::bwe::remotebwe::RemoteBweState;
use achilles_sfu::bwe::remotebwe::channel_observer::ChannelObserverState;
use achilles_sfu::bwe::remotebwe::nack_tracker::NackTrackerState;
use achilles_sfu::bwe::remotebwe::probe_controller::{ProbeControllerPhase, ProbeControllerState};
use achilles_sfu::ccutils::probe_regulator::ProbeRegulatorState;
use achilles_sfu::ccutils::trenddetector::{TrendDetectorState, TrendDirection};
use serde_json::{Value, json};

use super::cluster::cluster_value;
use super::go_float;

pub fn trend_state(state: TrendDetectorState<i64>) -> Value {
    let TrendDetectorState {
        config: _,
        start_time,
        num_samples,
        samples,
        lowest_value,
        highest_value,
        direction,
    } = state;
    let samples: Vec<Value> = samples.iter().map(|s| json!([s.value, s.at])).collect();
    json!({
        "start_time": start_time,
        "num_samples": num_samples,
        "samples": samples,
        "lowest_value": lowest_value,
        "highest_value": highest_value,
        "direction": direction_name(direction),
    })
}

pub fn nack_state(state: NackTrackerState) -> Value {
    let NackTrackerState {
        config: _,
        window_start_time,
        packets,
        repeated_nacks,
    } = state;
    json!({
        "window_start_time": window_start_time,
        "packets": packets,
        "repeated_nacks": repeated_nacks,
    })
}

pub fn observer_state(state: ChannelObserverState) -> Value {
    let ChannelObserverState {
        config: _,
        estimate_trend,
        nack_tracker,
    } = state;
    json!({
        "estimate_trend": trend_state(estimate_trend),
        "nack_tracker": nack_state(nack_tracker),
    })
}

pub fn controller_state(state: ProbeControllerState) -> Value {
    // Go only logs what the counters count
    let ProbeControllerState {
        config: _,
        state,
        state_switched_at,
        pci,
        rtt,
        probe_regulator,
        counters: _,
    } = state;
    let ProbeRegulatorState {
        config: _,
        probe_interval,
        probe_duration,
        next_probe_earliest_at,
    } = probe_regulator;
    let state = match state {
        ProbeControllerPhase::None => "none",
        ProbeControllerPhase::Probing => "probing",
        ProbeControllerPhase::Hangover => "hangover",
    };
    json!({
        "state": state,
        "state_switched_at": state_switched_at,
        "pci": cluster_value(pci),
        "rtt": go_float(rtt),
        "probe_regulator": {
            "probe_interval": probe_interval,
            "probe_duration": probe_duration,
            "next_probe_earliest_at": next_probe_earliest_at,
        },
    })
}

/// `with_probe` is whether the dump of the case has the probe controller.
pub fn remote_state(state: RemoteBweState, with_probe: bool) -> Value {
    let RemoteBweState {
        config: _,
        last_received_estimate,
        last_expected_bandwidth_usage,
        committed_channel_capacity,
        congestion_state,
        congestion_state_switched_at,
        rtt,
        channel_observer,
        probe_controller,
    } = state;
    let mut dump = json!({
        "last_received_estimate": last_received_estimate,
        "last_expected_bandwidth_usage": last_expected_bandwidth_usage,
        "committed_channel_capacity": committed_channel_capacity,
        "congestion_state": state_name(congestion_state),
        "congestion_state_switched_at": congestion_state_switched_at,
        "rtt": go_float(rtt),
        "channel_observer": observer_state(channel_observer),
    });
    if with_probe {
        dump["probe_controller"] = controller_state(probe_controller);
    }
    dump
}

pub fn direction_name(direction: TrendDirection) -> &'static str {
    match direction {
        TrendDirection::Inconclusive => "inconclusive",
        TrendDirection::Upward => "upward",
        TrendDirection::Downward => "downward",
    }
}

pub fn state_name(state: CongestionState) -> &'static str {
    match state {
        CongestionState::None => "none",
        CongestionState::EarlyWarning => "early_warning",
        CongestionState::Congested => "congested",
    }
}
