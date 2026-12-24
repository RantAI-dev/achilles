//! The dump of the prober.

use achilles_sfu::ccutils::prober::{ProbeClusterMode, ProberState};
use achilles_sfu::ccutils::prober_cluster::{Bucket, ClusterState};
use serde_json::{Value, json};

use super::cluster::cluster_value;

pub fn prober_state(state: ProberState) -> Value {
    let ProberState {
        cluster_id,
        clusters,
        active_cluster,
    } = state;
    let clusters: Vec<Value> = clusters.into_iter().map(cluster_state).collect();
    json!({
        "cluster_id": cluster_id,
        "clusters": clusters,
        "active_cluster": active_cluster.map(|id| id.0),
    })
}

pub fn cluster_state(state: ClusterState) -> Value {
    let ClusterState {
        info,
        mode,
        base_sleep_duration,
        num_buckets,
        bucket_idx,
        bucket,
        last_bucket,
        probe_bytes_sent,
        start_time,
        is_complete,
    } = state;
    let mode = match mode {
        ProbeClusterMode::Uniform => "uniform",
        ProbeClusterMode::LinearChirp => "linear_chirp",
    };
    let pair = |bucket: Bucket| {
        json!([
            bucket.expected_elapsed_duration,
            bucket.expected_probe_bytes_sent
        ])
    };
    json!({
        "info": cluster_value(info),
        "mode": mode,
        "base_sleep_duration": base_sleep_duration,
        "num_buckets": num_buckets,
        "bucket_idx": bucket_idx,
        "bucket": pair(bucket),
        "last_bucket": pair(last_bucket),
        "probe_bytes_sent": probe_bytes_sent,
        "start_time": start_time,
        "is_complete": is_complete,
    })
}
