//! Packets that were cut or changed on the way.

use achilles_media_codecs::{OpusTrackDecoder, TrackError, VideoLimits, Vp8TrackDecoder};

use crate::support::{Planes, Random, encode, packets, settings, voice};

const FLIPS: usize = 2_000;

fn video() -> (VideoLimits, Vec<Vec<u8>>) {
    let pictures: Vec<Planes> = (0..6)
        .map(|time| Planes::scene(48, 32, time * 3, 0))
        .collect();
    let group = encode(&settings(48, 32), &pictures);
    let limits = VideoLimits {
        max_pixels: 128 * 128,
        ..VideoLimits::default()
    };
    (limits, group.pictures.into_iter().map(|p| p.data).collect())
}

fn sound() -> Vec<Vec<u8>> {
    // Packets of a voice at a low rate and of the full band at a high one, in turn.
    let pcm = voice(960 * 4);
    let (low, high) = (packets(&pcm, 16_000), packets(&pcm, 96_000));
    low.into_iter()
        .zip(high)
        .flat_map(|(low, high)| [low, high])
        .collect()
}

fn play_video(limits: VideoLimits, frames: &[Vec<u8>]) {
    let mut track = Vp8TrackDecoder::new(limits);
    for frame in frames {
        assert_ne!(track.decode(frame).err(), Some(TrackError::Ended));
    }
}

fn play_sound(packets: &[Vec<u8>]) {
    let (mut track, mut out) = (OpusTrackDecoder::new().unwrap(), Vec::new());
    for packet in packets {
        out.clear();
        assert_ne!(
            track.recover(packet, 960, &mut out).err(),
            Some(TrackError::Ended)
        );
        assert_ne!(
            track.decode(packet, &mut out).err(),
            Some(TrackError::Ended)
        );
        assert!(out.iter().all(|s| s.abs() <= 2.0));
    }
}

/// The stream with one packet cut at each place in turn, up to and with the packet after it.
fn every_prefix(stream: &[Vec<u8>], play: impl Fn(&[Vec<u8>])) {
    for (i, packet) in stream.iter().enumerate() {
        for length in 0..packet.len() {
            let mut cut = stream[..stream.len().min(i + 2)].to_vec();
            cut[i].truncate(length);
            play(&cut);
        }
    }
}

fn bit_flips(stream: &[Vec<u8>], play: impl Fn(&[Vec<u8>])) {
    let mut random = Random(1);
    for _ in 0..FLIPS {
        let mut changed = stream.to_vec();
        let packet = random.below(stream.len());
        let byte = random.below(stream[packet].len());
        changed[packet][byte] ^= 1 << random.below(8);
        play(&changed);
    }
}

#[test]
fn a_cut_frame_does_not_end_a_video_track() {
    let (limits, frames) = video();
    every_prefix(&frames, |frames| play_video(limits, frames));
}

#[test]
fn a_changed_bit_does_not_end_a_video_track() {
    let (limits, frames) = video();
    bit_flips(&frames, |frames| play_video(limits, frames));
}

#[test]
fn a_cut_packet_does_not_end_a_sound_track() {
    every_prefix(&sound(), play_sound);
}

#[test]
fn a_changed_bit_does_not_end_a_sound_track() {
    bit_flips(&sound(), play_sound);
}
