//! Packets that were cut or changed on the way.

use achilles_media_codecs::{OpusTrackDecoder, TrackError, VideoLimits, Vp8TrackDecoder};

use crate::sound::distance;
use crate::support::{Planes, Random, encode, packets, settings, voice};
use crate::video::decode_all;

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

fn change(data: &mut [u8], random: &mut Random) {
    for _ in 0..4 {
        let byte = random.below(data.len());
        data[byte] ^= 1 << random.below(8);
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

#[test]
fn a_video_track_decodes_valid_frames_after_damage_as_without_it() {
    let (limits, frames) = video();
    let mut random = Random(2);
    let mut track = Vp8TrackDecoder::new(limits);
    track.decode(&frames[0]).unwrap();
    for frame in &frames[1..4] {
        let mut changed = frame.clone();
        change(&mut changed, &mut random);
        let _ = track.decode(&changed);
    }
    // A cut frame between key frames, and then a cut key frame.
    for frame in [&frames[4], &frames[0]] {
        let _ = track.decode(&frame[..frame.len() / 2]);
    }
    let fresh = decode_all(&mut Vp8TrackDecoder::new(limits), &frames);
    assert_eq!(decode_all(&mut track, &frames), fresh);
}

#[test]
fn a_sound_track_decodes_valid_packets_after_damage_as_without_it() {
    // A low rate and a high one, because the codec works in another way for each.
    for rate in [16_000, 96_000] {
        let stream = packets(&voice(960 * 100), rate);
        let mut random = Random(4);
        let mut tracks = [(); 2].map(|()| OpusTrackDecoder::new().unwrap());
        let mut of_damage = Vec::new();
        for (i, packet) in stream.iter().take(20).enumerate() {
            let mut damaged = packet.clone();
            if i % 2 == 0 {
                damaged.truncate(packet.len() / 2);
            } else {
                change(&mut damaged, &mut random);
            }
            let _ = tracks[0].decode(&damaged, &mut of_damage);
        }
        let mut sound = [(); 2].map(|()| Vec::new());
        for (track, sound) in tracks.iter_mut().zip(&mut sound) {
            for packet in &stream {
                track.decode(packet, sound).unwrap();
            }
        }
        // Opus carries state over packets, so only the end of two seconds is compared. A difference
        // 30 dB under the sound is far less than what the coding itself changes.
        let tail = sound[0].len() - 960 * 2 * 10;
        let apart = distance(&sound[1][tail..], &sound[0][tail..]);
        assert!(apart > 30.0, "{apart} dB at {rate}");
    }
}
