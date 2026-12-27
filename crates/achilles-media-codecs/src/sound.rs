//! The one form of sound here: 48 kHz, stereo, interleaved `f32`.

pub(crate) const RATE: i32 = 48_000;
pub(crate) const CHANNELS: usize = 2;

/// Samples that are not finite become 0, the others are limited to `-limit..=limit`.
pub(crate) fn clean(samples: &mut [f32], limit: f32) {
    for s in samples {
        *s = if s.is_finite() {
            s.clamp(-limit, limit)
        } else {
            0.0
        };
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn clean_gives_finite_samples_within_the_limit() {
        let mut samples = [
            f32::NAN,
            f32::INFINITY,
            f32::NEG_INFINITY,
            3.0,
            -3.0,
            1.5,
            -0.25,
        ];
        super::clean(&mut samples, 2.0);
        assert_eq!(samples, [0.0, 0.0, 0.0, 2.0, -2.0, 1.5, -0.25]);
    }
}
