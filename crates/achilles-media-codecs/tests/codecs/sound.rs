use achilles_media_codecs::{
    AudioCodec, AudioConfig, AudioEncoder, EncodeError, OpusTrackDecoder, TrackError,
};
use opus_pure::{Application, OpusDecoder, OpusEncoder, Signal};

use crate::support::{Random, packets, voice};

/// 20 ms of stereo sound: a wideband voice, and the full band.
const VOICE_HEADER: u8 = 9 << 3 | 4;
const FULL_HEADER: u8 = 31 << 3 | 4;

fn encoder(bits_per_second: u32) -> AudioEncoder {
    AudioEncoder::new(AudioCodec::Opus, bits_per_second).unwrap()
}

/// How much louder the sound is than its difference to `other`, in decibels.
pub fn distance(sound: &[f32], other: &[f32]) -> f64 {
    let difference = sound
        .iter()
        .zip(other)
        .map(|(&a, &b)| f64::from(a) - f64::from(b));
    10.0 * (power(sound.iter().map(|&s| f64::from(s))) / power(difference)).log10()
}

fn power(samples: impl Iterator<Item = f64>) -> f64 {
    samples.map(|s| s * s).sum()
}

#[test]
fn the_sound_comes_back_after_the_delay_and_to_its_end() {
    let pcm = voice(48_000 + 100);
    let mut encoder = encoder(160_000);
    assert_eq!(
        (encoder.samples_per_packet(), encoder.config()),
        (960, AudioConfig::Opus)
    );
    let delay = encoder.delay_samples() as usize;
    let mut packets = Vec::new();
    encoder.push(&pcm, &mut packets).unwrap();
    assert_eq!(packets.len(), 50);
    encoder.finish(&mut packets).unwrap();
    assert_eq!(packets.len(), (pcm.len() / 2 + delay).div_ceil(960));
    let (mut track, mut sound) = (OpusTrackDecoder::new().unwrap(), Vec::new());
    for packet in &packets {
        assert_eq!(track.decode(packet, &mut sound), Ok(960));
    }
    let at = |delay: usize| distance(&pcm, &sound[delay * 2..]);
    assert!(at(delay) > 15.0, "{} dB", at(delay));
    assert!((delay - 40..delay + 40).all(|d| at(d) <= at(delay)));
    // The last 20 ms alone, which only the padding brings out of the encoder.
    let tail = pcm.len() - 960 * 2;
    assert!(distance(&pcm[tail..], &sound[delay * 2 + tail..]) > 10.0);
}

#[test]
fn pieces_of_any_length_give_the_packets_of_one_piece() {
    let pcm = voice(48_000);
    // A low rate, a middle one and a high one, because the encoder works in another way for each.
    for rate in [16_000, 32_000, 128_000] {
        let whole = packets(&pcm, rate);
        assert_eq!(whole, packets(&pcm, rate));
        let (mut encoder, mut pieces) = (encoder(rate), Vec::new());
        let (mut random, mut rest) = (Random(3), &pcm[..]);
        while !rest.is_empty() {
            let piece;
            (piece, rest) = rest.split_at((random.below(3000) * 2).min(rest.len()));
            encoder.push(piece, &mut pieces).unwrap();
        }
        encoder.finish(&mut pieces).unwrap();
        assert_eq!(whole, pieces, "{rate}");
    }
}

#[test]
fn input_that_is_not_sound_is_cleaned() {
    let clean = voice(9600);
    let (mut dirty, mut expected) = (clean.clone(), clean);
    for (i, bad, good) in [
        (5, f32::NAN, 0.0),
        (1000, f32::INFINITY, 0.0),
        (1001, f32::NEG_INFINITY, 0.0),
        (3000, 40.0, 1.0),
        (3001, -1.01, -1.0),
    ] {
        (dirty[i], expected[i]) = (bad, good);
    }
    assert_eq!(packets(&dirty, 64_000), packets(&expected, 64_000));
    let all = packets(&vec![f32::NAN; 9600], 64_000);
    assert_eq!(all, packets(&vec![0.0; 9600], 64_000));
}

#[test]
fn half_a_stereo_sample_is_refused_and_changes_nothing() {
    let mut encoder = encoder(64_000);
    let mut out = Vec::new();
    assert_eq!(
        encoder.push(&[0.5; 1921], &mut out),
        Err(EncodeError::Settings)
    );
    let pcm = voice(960);
    encoder.push(&pcm, &mut out).unwrap();
    encoder.finish(&mut out).unwrap();
    assert_eq!(out, packets(&pcm, 64_000));
}

#[test]
fn an_encoder_without_input_gives_no_packet() {
    assert!(packets(&[], 64_000).is_empty());
    assert_eq!(packets(&[0.0; 2], 64_000).len(), 1);
}

#[test]
fn only_the_rates_of_opus_are_taken() {
    for rate in [0, 5_999, 510_001, u32::MAX] {
        let made = AudioEncoder::new(AudioCodec::Opus, rate);
        assert_eq!(made.err(), Some(EncodeError::Settings), "{rate}");
    }
    encoder(6_000);
    encoder(510_000);
}

#[test]
fn silence_is_sent_like_any_other_sound() {
    let mut pcm = voice(9600);
    pcm.resize(48_000 * 3 * 2, 0.0);
    for rate in [16_000, 64_000] {
        assert!(
            packets(&pcm, rate).iter().all(|packet| packet.len() > 2),
            "{rate}"
        );
    }
}

#[test]
fn a_packet_without_sound_is_filled_like_a_loss() {
    let speech = packets(&voice(9600), 24_000);
    // One frame of 0 and of 1 byte, two of them, and three with padding.
    let cases: [(&[u8], usize); 6] = [
        (&[VOICE_HEADER], 960),
        (&[VOICE_HEADER, 0], 960),
        (&[FULL_HEADER], 960),
        (&[FULL_HEADER | 1], 1920),
        (&[FULL_HEADER | 1, 9, 9], 1920),
        (&[VOICE_HEADER | 3, 0x43, 2, 9, 9, 9, 0, 0], 2880),
    ];
    for (packet, samples) in cases {
        let mut tracks = [(); 2].map(|()| OpusTrackDecoder::new().unwrap());
        let mut sound = [(); 2].map(|()| Vec::new());
        for (track, sound) in tracks.iter_mut().zip(&mut sound) {
            for packet in &speech {
                track.decode(packet, sound).unwrap();
            }
        }
        assert_eq!(tracks[0].decode(packet, &mut sound[0]), Ok(samples));
        assert_eq!(tracks[1].conceal(samples, &mut sound[1]), Ok(samples));
        assert_eq!(sound[0], sound[1], "{packet:?}");
    }
}

#[test]
fn an_empty_packet_and_one_over_the_limit_are_refused() {
    let mut track = OpusTrackDecoder::new().unwrap();
    let mut out = vec![0.25];
    assert_eq!(track.decode(&[], &mut out), Err(TrackError::Damaged));
    // 48 frames of 2.5 ms, as long as a frame may be, and two bytes of padding.
    let mut packet = vec![28 << 3 | 3, 0x80 | 0x40 | 48, 1];
    packet.extend([255, 255].repeat(47));
    packet.resize(61_298, 0);
    assert_eq!(track.decode(&packet, &mut out), Ok(5760));
    out.truncate(1);
    packet.push(0);
    assert_eq!(track.decode(&packet, &mut out), Err(TrackError::TooLarge));
    assert_eq!(out, [0.25]);
}

#[test]
fn a_hole_has_a_length_in_steps_of_the_format() {
    let mut track = OpusTrackDecoder::new().unwrap();
    let speech = packets(&voice(9600), 24_000);
    let mut out = Vec::new();
    track.decode(&speech[0], &mut out).unwrap();
    out.clear();
    for samples in [1, 119, 121, 961, 5761, 5880, usize::MAX] {
        assert_eq!(
            track.conceal(samples, &mut out),
            Err(TrackError::Unsupported)
        );
        let recovered = track.recover(&speech[2], samples, &mut out);
        assert_eq!(recovered, Err(TrackError::Unsupported));
    }
    assert!(out.is_empty());
    for samples in [0, 120, 960, 1080, 5760] {
        out.clear();
        assert_eq!(track.conceal(samples, &mut out), Ok(samples));
        assert_eq!(track.recover(&speech[2], samples, &mut out), Ok(samples));
        assert_eq!(out.len(), samples * 4);
    }
}

/// 20 ms packets of speech, each with a spare copy of the one before it.
fn speech_with_copies() -> Vec<Vec<u8>> {
    // Our own encoder sends no copies, so this one is the codec itself.
    let pcm = voice(960 * 20);
    let mut encoder = OpusEncoder::new(48_000, 2, Application::Voip).unwrap();
    encoder.bitrate_bps = 24_000;
    encoder.force_channels = Some(1);
    encoder.signal_type = Some(Signal::Voice);
    encoder.use_inband_fec = true;
    encoder.packet_loss_perc = 30;
    let mut buffer = [0; 1500];
    let mut packets = Vec::new();
    for input in pcm.chunks(960 * 2) {
        let bytes = encoder.encode(input, 960, &mut buffer).unwrap();
        packets.push(buffer[..bytes].to_vec());
    }
    packets
}

/// A track and the codec itself, both after these packets.
fn both_after(packets: &[Vec<u8>]) -> (OpusTrackDecoder, OpusDecoder) {
    let (mut track, mut codec) = (
        OpusTrackDecoder::new().unwrap(),
        OpusDecoder::new(48_000, 2).unwrap(),
    );
    let (mut sound, mut raw) = (Vec::new(), vec![0.0; 5760 * 2]);
    for packet in packets {
        track.decode(packet, &mut sound).unwrap();
        codec.decode(packet, 5760, &mut raw).unwrap();
    }
    (track, codec)
}

#[test]
fn a_hole_is_filled_from_the_copy_in_the_next_packet() {
    let packets = speech_with_copies();
    let lost = 12;
    let filled = |fill: &dyn Fn(&mut OpusTrackDecoder, &mut Vec<f32>)| {
        let (mut track, mut sound) = (OpusTrackDecoder::new().unwrap(), Vec::new());
        for packet in &packets[..lost] {
            track.decode(packet, &mut sound).unwrap();
        }
        sound.clear();
        fill(&mut track, &mut sound);
        assert_eq!(sound.len(), 960 * 2);
        sound
    };
    let next = &packets[lost + 1];
    let real = filled(&|t, out| assert_eq!(t.decode(&packets[lost], out), Ok(960)));
    let copy = filled(&|t, out| assert_eq!(t.recover(next, 960, out), Ok(960)));
    let concealed = filled(&|t, out| assert_eq!(t.conceal(960, out), Ok(960)));
    let gain = distance(&real, &copy) - distance(&real, &concealed);
    assert!(gain > 3.0, "{gain} dB");
    // A hole longer than the copy: what lies before the copy is concealed.
    for samples in [1920, 2880] {
        let (mut track, mut codec) = both_after(&packets[..lost]);
        let (mut sound, mut raw) = (Vec::new(), vec![0.0; samples * 2]);
        assert_eq!(codec.decode_fec(next, samples, &mut raw).unwrap(), samples);
        assert_eq!(track.recover(next, samples, &mut sound), Ok(samples));
        assert_eq!(sound, raw);
    }
    // Nothing there to take a copy from.
    let broken = [next[0] | 1, 1, 2, 3, 4, 5];
    for next in [
        &[][..],
        &next[..1],
        &next[..2],
        &broken[..],
        &vec![next[0]; 70_000],
    ] {
        let sound = filled(&|t, out| assert_eq!(t.recover(next, 960, out), Ok(960)));
        assert_eq!(sound, concealed);
    }
}

#[test]
fn a_hole_the_codec_can_not_conceal_is_filled_with_silence() {
    let packets = speech_with_copies();
    let (next, lost) = (&packets[13], 12);
    // The codec can not conceal 15 ms of speech, as the whole hole or after 20 ms of it.
    for samples in [720, 1680] {
        let (mut track, mut codec) = both_after(&packets[..lost]);
        let mut raw = vec![0.0; samples * 2];
        assert!(codec.decode_fec(next, samples, &mut raw).is_err());
        let mut sound = Vec::new();
        assert_eq!(track.recover(next, samples, &mut sound), Ok(samples));
        assert_eq!(sound, vec![0.0; samples * 2]);
        assert_eq!(track.conceal(samples, &mut sound), Ok(samples));
        assert_eq!(sound.len(), samples * 4);
        assert_eq!(track.decode(next, &mut sound), Ok(960));
    }
}

#[test]
fn a_hole_has_its_full_length_when_the_next_packet_is_noise() {
    let packets = speech_with_copies();
    let (mut track, _) = both_after(&packets[..12]);
    let (mut random, mut sound) = (Random(11), Vec::new());
    for _ in 0..500 {
        // A header of the speech layer alone, in any of its bandwidths and lengths.
        let mut next = vec![(random.below(12) << 3 | 4) as u8];
        next.extend((0..2 + random.below(80)).map(|_| random.next() as u8));
        for samples in [960, 1920] {
            sound.clear();
            assert_eq!(track.recover(&next, samples, &mut sound), Ok(samples));
            assert_eq!(sound.len(), samples * 2);
        }
    }
}

#[test]
fn decoded_sound_is_limited_and_keeps_what_is_a_little_loud() {
    let mut random = Random(5);
    let (mut track, mut codec) = (
        OpusTrackDecoder::new().unwrap(),
        OpusDecoder::new(48_000, 2).unwrap(),
    );
    let (mut sound, mut raw) = (Vec::new(), [0.0; 960 * 2]);
    let (mut over, mut between) = (0, 0);
    for _ in 0..500 {
        let mut packet = vec![FULL_HEADER];
        packet.extend((0..60).map(|_| random.next() as u8));
        sound.clear();
        assert_eq!(track.decode(&packet, &mut sound), Ok(960));
        assert_eq!(codec.decode(&packet, 960, &mut raw).unwrap(), 960);
        for (&sample, &raw) in sound.iter().zip(&raw) {
            assert_eq!(sample, raw.clamp(-2.0, 2.0));
            over += usize::from(raw.abs() > 2.0);
            between += usize::from(raw.abs() > 1.0 && raw.abs() <= 2.0);
        }
    }
    assert!(
        over > 0 && between > 0,
        "{over} over the limit, {between} between 1 and 2"
    );
}
