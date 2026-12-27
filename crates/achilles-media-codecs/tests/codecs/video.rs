use achilles_media_codecs::{
    Decoded, EncodeError, GroupQuality, I420, TrackError, VideoLimits, VideoSettings,
    Vp8TrackDecoder, encode_group,
};
use vp8_encoder::{Encoder, EncoderConfig, Picture};

use crate::support::{Planes, encode, error, pixels, settings};

fn scene(length: u32, start: u32) -> Vec<Planes> {
    (start..start + length)
        .map(|time| Planes::scene(64, 48, time, 0))
        .collect()
}

pub fn decode_all<'a>(
    track: &mut Vp8TrackDecoder,
    frames: impl IntoIterator<Item = &'a Vec<u8>>,
) -> Vec<Vec<u8>> {
    frames
        .into_iter()
        .map(|frame| match track.decode(frame) {
            Ok(Decoded::Shown(picture)) => pixels(&picture),
            other => panic!("{other:?}"),
        })
        .collect()
}

fn decoder() -> Vp8TrackDecoder {
    Vp8TrackDecoder::new(VideoLimits::default())
}

#[test]
fn a_group_decodes_alone_and_looks_like_its_pictures() {
    let settings = settings(64, 48);
    let (first, second) = (scene(12, 0), scene(12, 12));
    let groups = [encode(&settings, &first), encode(&settings, &second)];
    assert_eq!(groups[0].config, groups[1].config);
    for group in &groups {
        assert_eq!(
            group.pictures.iter().map(|p| p.index).collect::<Vec<_>>(),
            Vec::from_iter(0..12)
        );
        assert!(group.pictures.iter().all(|p| p.keyframe == (p.index == 0)));
    }
    let frames = |i: usize| groups[i].pictures.iter().map(|p| &p.data);
    let alone = decode_all(&mut decoder(), frames(1));
    let joined = decode_all(&mut decoder(), frames(0).chain(frames(1)));
    assert_eq!(alone, joined[12..]);
    for (shown, source) in joined.iter().zip(first.iter().chain(&second)) {
        let error = error(shown, &pixels(&source.view()));
        assert!(error < 40.0, "mean squared error {error}");
    }
}

#[test]
fn the_same_pictures_give_the_same_bytes() {
    let settings = settings(64, 48);
    let tight = encode(&settings, &scene(8, 0));
    assert_eq!(tight, encode(&settings, &scene(8, 0)));
    let padded: Vec<Planes> = (0..8).map(|time| Planes::scene(64, 48, time, 13)).collect();
    assert_eq!(tight, encode(&settings, &padded));
}

#[test]
fn a_dense_picture_after_a_still_one_is_not_left_out() {
    let mut settings = settings(320, 240);
    settings.target_bits_per_second = 300_000;
    let mut pictures = vec![Planes::scene(320, 240, 0, 0); 10];
    pictures.extend((0..5).map(|time| Planes::noise(320, 240, time)));
    let group = encode(&settings, &pictures);
    assert_eq!(group.pictures.len(), pictures.len());
}

#[test]
fn a_picture_that_is_left_out_leaves_a_hole_in_the_positions() {
    let mut settings = settings(320, 240);
    settings.target_bits_per_second = 2_000;
    let pictures: Vec<Planes> = (0..50).map(|time| Planes::noise(320, 240, time)).collect();
    let group = encode(&settings, &pictures);
    assert!(group.pictures.len() < 50);
    assert_eq!(group.pictures[0].index, 0);
    assert!(group.pictures.windows(2).all(|p| p[0].index < p[1].index));
    decode_all(&mut decoder(), group.pictures.iter().map(|p| &p.data));
}

#[test]
fn settings_that_do_not_work_are_refused() {
    let good = settings(64, 48);
    let changes: [fn(&mut VideoSettings); 9] = [
        |s| s.width = 0,
        |s| s.height = 0,
        |s| s.width = 63,
        |s| s.height = 47,
        |s| (s.width, s.height) = (16_384, 2),
        |s| (s.width, s.height) = (4096, 2306),
        |s| s.pictures_per_second = 0,
        |s| s.group_len = 0,
        |s| s.target_bits_per_second = 0,
    ];
    assert_eq!(good.check(), Ok(()));
    let largest = VideoSettings {
        width: 4096,
        height: 2304,
        ..good
    };
    assert_eq!(largest.check(), Ok(()));
    let picture = Planes::scene(64, 48, 0, 0);
    for (i, change) in changes.iter().enumerate() {
        let mut bad = good;
        change(&mut bad);
        assert_eq!(bad.check(), Err(EncodeError::Settings), "change {i}");
        let group = encode_group(&bad, GroupQuality::initial(&good), &[picture.view()]);
        assert_eq!(group, Err(EncodeError::Settings), "change {i}");
    }
}

#[test]
fn pictures_that_do_not_fit_the_settings_are_refused() {
    let mut settings = settings(64, 48);
    settings.group_len = 2;
    let quality = GroupQuality::initial(&settings);
    let (good, small) = (Planes::scene(64, 48, 0, 0), Planes::scene(62, 48, 0, 0));
    let refused = |pictures: &[I420<'_>]| {
        assert_eq!(
            encode_group(&settings, quality, pictures),
            Err(EncodeError::Picture)
        );
    };
    refused(&[]);
    refused(&[good.view(), small.view()]);
    refused(&[good.view(); 3]);
    assert!(encode_group(&settings, quality, &[good.view(); 2]).is_ok());
}

#[test]
fn a_track_may_have_an_odd_size() {
    for (width, height) in [(35, 27), (1, 1), (17, 16), (16, 33)] {
        let source = Planes::scene(width, height, 3, 0);
        let picture = Picture {
            width,
            height,
            y: &source.y,
            u: &source.u,
            v: &source.v,
            y_stride: source.y_stride,
            uv_stride: source.uv_stride,
        };
        let mut encoder = Encoder::new(EncoderConfig::new(width, height, 25, 2_000_000)).unwrap();
        let frame = encoder.encode(&picture, false).unwrap().unwrap();
        let mut track = decoder();
        let Ok(Decoded::Shown(shown)) = track.decode(&frame.data) else {
            panic!("not shown")
        };
        assert_eq!((shown.width(), shown.height()), (width, height));
        assert_eq!(
            shown.u().len(),
            (width.div_ceil(2) * height.div_ceil(2)) as usize
        );
        let error = error(&pixels(&shown), &pixels(&source.view()));
        assert!(error < 40.0, "{width}x{height}: mean squared error {error}");
    }
}

#[test]
fn a_track_waits_for_a_keyframe_after_a_loss_and_after_an_error() {
    let group = encode(&settings(64, 48), &scene(3, 0));
    let [key, second, third] = [0, 1, 2].map(|i| group.pictures[i].data.as_slice());
    let large = [key, &vec![0; 100_000]].concat();
    let limits = VideoLimits {
        max_frame_bytes: 100_000,
        ..VideoLimits::default()
    };
    let mut track = Vp8TrackDecoder::new(limits);
    let waits = |track: &mut Vp8TrackDecoder| {
        assert_eq!(track.decode(third).unwrap_err(), TrackError::NeedsKeyframe);
        assert!(track.decode(key).is_ok());
        assert!(track.decode(second).is_ok());
    };
    waits(&mut track);
    track.lost();
    waits(&mut track);
    let cases: [(&[u8], TrackError); 5] = [
        (&large, TrackError::TooLarge),
        (&[], TrackError::Damaged),
        (&key[..5], TrackError::Damaged),
        (&key[..12], TrackError::Damaged),
        (&[7 << 1, 0, 0], TrackError::Unsupported),
    ];
    for (frame, error) in cases {
        assert_eq!(track.decode(frame).unwrap_err(), error);
        waits(&mut track);
    }
}
