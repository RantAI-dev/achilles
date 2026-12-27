//! The probe cluster as the case files write it.

use achilles_sfu::ccutils::probe_signal::ProbeSignal;
use achilles_sfu::ccutils::prober::{
    PROBE_CLUSTER_INFO_INVALID, ProbeClusterGoal, ProbeClusterId, ProbeClusterInfo,
    ProbeClusterResult,
};
use serde_json::{Value, json};

use super::values::{flag, int, keys, time};

pub fn id(value: &Value) -> ProbeClusterId {
    let number = value.as_u64().and_then(|n| u32::try_from(n).ok());
    ProbeClusterId(number.unwrap_or_else(|| panic!("the number of a cluster: {value}")))
}

pub fn goal(value: &Value) -> ProbeClusterGoal {
    keys(
        value,
        &[
            "available_bandwidth_bps",
            "expected_usage_bps",
            "desired_bps",
            "duration",
            "desired_bytes",
        ],
    );
    ProbeClusterGoal {
        available_bandwidth_bps: int(&value["available_bandwidth_bps"]),
        expected_usage_bps: int(&value["expected_usage_bps"]),
        desired_bps: int(&value["desired_bps"]),
        duration: int(&value["duration"]),
        desired_bytes: int(&value["desired_bytes"]),
    }
}

pub fn result(value: &Value) -> ProbeClusterResult {
    keys(
        value,
        &[
            "start_time",
            "end_time",
            "packets_probe",
            "bytes_probe",
            "packets_non_probe_primary",
            "bytes_non_probe_primary",
            "packets_non_probe_rtx",
            "bytes_non_probe_rtx",
            "is_completed",
        ],
    );
    ProbeClusterResult {
        start_time: time(&value["start_time"]),
        end_time: time(&value["end_time"]),
        packets_probe: int(&value["packets_probe"]),
        bytes_probe: int(&value["bytes_probe"]),
        packets_non_probe_primary: int(&value["packets_non_probe_primary"]),
        bytes_non_probe_primary: int(&value["bytes_non_probe_primary"]),
        packets_non_probe_rtx: int(&value["packets_non_probe_rtx"]),
        bytes_non_probe_rtx: int(&value["bytes_non_probe_rtx"]),
        is_completed: flag(&value["is_completed"]),
    }
}

/// A probe cluster, `null` for the empty one.
pub fn cluster(value: &Value) -> ProbeClusterInfo {
    if value.is_null() {
        return PROBE_CLUSTER_INFO_INVALID;
    }
    keys(value, &["id", "created_at", "goal", "result"]);
    ProbeClusterInfo {
        id: id(&value["id"]),
        created_at: time(&value["created_at"]),
        goal: goal(&value["goal"]),
        result: result(&value["result"]),
    }
}

pub fn cluster_value(info: ProbeClusterInfo) -> Value {
    if info == PROBE_CLUSTER_INFO_INVALID {
        return Value::Null;
    }
    let ProbeClusterInfo {
        id,
        created_at,
        goal,
        result,
    } = info;
    let ProbeClusterGoal {
        available_bandwidth_bps,
        expected_usage_bps,
        desired_bps,
        duration,
        desired_bytes,
    } = goal;
    let ProbeClusterResult {
        start_time,
        end_time,
        packets_probe,
        bytes_probe,
        packets_non_probe_primary,
        bytes_non_probe_primary,
        packets_non_probe_rtx,
        bytes_non_probe_rtx,
        is_completed,
    } = result;
    json!({
        "id": id.0,
        "created_at": created_at,
        "goal": {
            "available_bandwidth_bps": available_bandwidth_bps,
            "expected_usage_bps": expected_usage_bps,
            "desired_bps": desired_bps,
            "duration": duration,
            "desired_bytes": desired_bytes,
        },
        "result": {
            "start_time": start_time,
            "end_time": end_time,
            "packets_probe": packets_probe,
            "bytes_probe": bytes_probe,
            "packets_non_probe_primary": packets_non_probe_primary,
            "bytes_non_probe_primary": bytes_non_probe_primary,
            "packets_non_probe_rtx": packets_non_probe_rtx,
            "bytes_non_probe_rtx": bytes_non_probe_rtx,
            "is_completed": is_completed,
        },
    })
}

pub fn signal(value: &Value) -> ProbeSignal {
    match value.as_str() {
        Some("inconclusive") => ProbeSignal::Inconclusive,
        Some("congesting") => ProbeSignal::Congesting,
        Some("not_congesting") => ProbeSignal::NotCongesting,
        _ => panic!("unknown signal {value}"),
    }
}
