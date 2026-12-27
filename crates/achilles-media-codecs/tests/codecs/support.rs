//! Pictures and sound that are the same on every run.

use achilles_media_codecs::{
    AudioCodec, AudioEncoder, Effort, Group, GroupQuality, I420, VideoCodec, VideoSettings,
    encode_group,
};

/// Marsaglia's xorshift.
pub struct Random(pub u32);

impl Random {
    pub fn next(&mut self) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        self.0
    }

    pub fn below(&mut self, n: usize) -> usize {
        self.next() as usize % n
    }
}

#[derive(Clone)]
pub struct Planes {
    pub width: u32,
    pub height: u32,
    pub y: Vec<u8>,
    pub u: Vec<u8>,
    pub v: Vec<u8>,
    pub y_stride: usize,
    pub uv_stride: usize,
}

impl Planes {
    /// A slope with a square that moves, and `padding` bytes of noise after each row.
    pub fn scene(width: u32, height: u32, time: u32, padding: usize) -> Self {
        let mut noise = Random(time + 1);
        let mut plane = |w: u32, h: u32, base: u32| {
            let mut bytes = Vec::new();
            for row in 0..h {
                for col in 0..w {
                    let square = (col + w - time % w) % w < w / 4 && row > h / 3 && row < h * 2 / 3;
                    bytes.push((base + (row + col) / 2 % 64 + u32::from(square) * 70) as u8);
                }
                bytes.extend((0..padding).map(|_| noise.next() as u8));
            }
            bytes
        };
        let (cw, ch) = (width.div_ceil(2), height.div_ceil(2));
        Self {
            width,
            height,
            y: plane(width, height, 60),
            u: plane(cw, ch, 100),
            v: plane(cw, ch, 120),
            y_stride: width as usize + padding,
            uv_stride: cw as usize + padding,
        }
    }

    /// Every pixel is noise, a new picture for each `time`.
    pub fn noise(width: u32, height: u32, time: u32) -> Self {
        let mut picture = Self::scene(width, height, time, 0);
        let mut random = Random(time + 77);
        for plane in [&mut picture.y, &mut picture.u, &mut picture.v] {
            plane.iter_mut().for_each(|p| *p = random.next() as u8);
        }
        picture
    }

    pub fn view(&self) -> I420<'_> {
        I420::new(
            self.width,
            self.height,
            &self.y,
            &self.u,
            &self.v,
            self.y_stride,
            self.uv_stride,
        )
        .unwrap()
    }
}

/// The pixels of a picture, without what lies between its rows.
pub fn pixels(picture: &I420<'_>) -> Vec<u8> {
    let (w, h) = (picture.width() as usize, picture.height() as usize);
    let (cw, ch) = (w.div_ceil(2), h.div_ceil(2));
    let mut all = Vec::new();
    for (plane, stride, w, h) in [
        (picture.y(), picture.y_stride(), w, h),
        (picture.u(), picture.uv_stride(), cw, ch),
        (picture.v(), picture.uv_stride(), cw, ch),
    ] {
        for row in 0..h {
            all.extend_from_slice(&plane[row * stride..][..w]);
        }
    }
    all
}

/// The mean squared error of two pictures of one size.
pub fn error(a: &[u8], b: &[u8]) -> f64 {
    assert_eq!(a.len(), b.len());
    let sum: f64 = a
        .iter()
        .zip(b)
        .map(|(&a, &b)| (f64::from(a) - f64::from(b)).powi(2))
        .sum();
    sum / a.len() as f64
}

pub fn settings(width: u32, height: u32) -> VideoSettings {
    VideoSettings {
        codec: VideoCodec::Vp8,
        width,
        height,
        pictures_per_second: 25,
        group_len: 50,
        effort: Effort::Balanced,
        target_bits_per_second: 400_000,
    }
}

pub fn encode(settings: &VideoSettings, pictures: &[Planes]) -> Group {
    let views: Vec<I420<'_>> = pictures.iter().map(Planes::view).collect();
    encode_group(settings, GroupQuality::initial(settings), &views).unwrap()
}

/// Stereo, `length` samples per channel: a voice of changing pitch in pulses, with a little noise,
/// and quieter on the right.
pub fn voice(length: usize) -> Vec<f32> {
    let mut random = Random(9);
    let mut phase = 0.0_f32;
    (0..length)
        .flat_map(|i| {
            let time = i as f32 / 48_000.0;
            phase = (phase + (140.0 + 40.0 * (time * 5.0).sin()) / 48_000.0).fract();
            let loud = 0.15 + 0.15 * (time * 9.0).sin().abs();
            let noise = (random.next() % 1000) as f32 / 1000.0 - 0.5;
            let sample = loud * ((-phase * 9.0).exp() * (phase * 40.0).sin() + 0.05 * noise);
            [sample, sample * 0.6]
        })
        .collect()
}

pub fn packets(pcm: &[f32], bits_per_second: u32) -> Vec<Vec<u8>> {
    let mut encoder = AudioEncoder::new(AudioCodec::Opus, bits_per_second).unwrap();
    let mut out = Vec::new();
    encoder.push(pcm, &mut out).unwrap();
    encoder.finish(&mut out).unwrap();
    out
}
