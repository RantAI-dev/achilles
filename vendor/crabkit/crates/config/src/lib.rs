//! The two sections of the server configuration that the engine reads.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct RoomConfig {
    pub auto_create: bool,
    pub enabled_codecs: Vec<CodecSpec>,
    pub max_participants: u32,
    /// seconds
    pub empty_timeout: u32,
    /// seconds
    pub departure_timeout: u32,
    pub enable_remote_unmute: bool,
    pub playout_delay: PlayoutDelay,
    pub sync_streams: bool,
    pub max_metadata_size: u32,
    pub max_room_name_length: usize,
    pub max_participant_identity_length: usize,
}

impl Default for RoomConfig {
    fn default() -> Self {
        let codecs = [
            "audio/PCMU",
            "audio/PCMA",
            "audio/opus",
            "audio/red",
            "video/VP8",
            "video/H264",
            "video/VP9",
            "video/AV1",
            "video/H265",
            "video/rtx",
        ];
        Self {
            auto_create: true,
            enabled_codecs: codecs
                .iter()
                .map(|m| CodecSpec { mime: (*m).into(), fmtp_line: String::new() })
                .collect(),
            max_participants: 0,
            empty_timeout: 5 * 60,
            departure_timeout: 20,
            enable_remote_unmute: false,
            playout_delay: PlayoutDelay::default(),
            sync_streams: false,
            max_metadata_size: 0,
            max_room_name_length: 0,
            max_participant_identity_length: 0,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct CodecSpec {
    pub mime: String,
    pub fmtp_line: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct PlayoutDelay {
    pub enabled: bool,
    pub min: u32,
    pub max: u32,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct LimitConfig {
    pub num_tracks: i32,
    pub bytes_per_sec: f32,
    pub subscription_limit_video: i32,
    pub subscription_limit_audio: i32,
    pub max_metadata_size: u32,
    pub max_attributes_size: u32,
    pub max_room_name_length: usize,
    pub max_participant_identity_length: usize,
    pub max_participant_name_length: usize,
    pub signal_message_size_limit: usize,
    pub max_api_request_body_size: usize,
    pub max_data_track_custom_encoding_length: usize,
    pub max_data_blob_key_length: usize,
    pub max_data_blobs_size: u32,
}

impl Default for LimitConfig {
    fn default() -> Self {
        Self {
            num_tracks: 0,
            bytes_per_sec: 0.0,
            subscription_limit_video: 0,
            subscription_limit_audio: 0,
            max_metadata_size: 512 * 1024,
            max_attributes_size: 64 * 1024,
            max_room_name_length: 256,
            max_participant_identity_length: 256,
            max_participant_name_length: 256,
            signal_message_size_limit: 2 << 20,
            max_api_request_body_size: 10 << 20,
            max_data_track_custom_encoding_length: 32,
            max_data_blob_key_length: 256,
            max_data_blobs_size: 64_000,
        }
    }
}
