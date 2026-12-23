//! The colour space arithmetic of [`crate::ooxml::color`], on parts in `0..=1`.

/// The sRGB transfer function of IEC 61966-2-1.
pub(super) fn srgb_to_linear(part: f64) -> f64 {
    if part <= 0.04045 {
        part / 12.92
    } else {
        ((part + 0.055) / 1.055).powf(2.4)
    }
}

/// Its inverse.
pub(super) fn linear_to_srgb(part: f64) -> f64 {
    if part <= 0.003_130_8 {
        part * 12.92
    } else {
        1.055 * part.powf(1.0 / 2.4) - 0.055
    }
}

/// `[hue, saturation, lightness]`, the hue as a fraction of a turn.
pub(super) fn rgb_to_hsl([red, green, blue]: [f64; 3]) -> [f64; 3] {
    let max = red.max(green).max(blue);
    let min = red.min(green).min(blue);
    let lightness = (max + min) / 2.0;
    let chroma = max - min;
    if chroma <= 0.0 {
        return [0.0, 0.0, lightness];
    }
    let saturation = chroma / (1.0 - (2.0 * lightness - 1.0).abs());
    let sector = if max <= red {
        ((green - blue) / chroma).rem_euclid(6.0)
    } else if max <= green {
        (blue - red) / chroma + 2.0
    } else {
        (red - green) / chroma + 4.0
    };
    [sector / 6.0, saturation, lightness]
}

pub(super) fn hsl_to_rgb([hue, saturation, lightness]: [f64; 3]) -> [f64; 3] {
    let chroma = (1.0 - (2.0 * lightness - 1.0).abs()) * saturation;
    let sector = hue.rem_euclid(1.0) * 6.0;
    let second = chroma * (1.0 - (sector.rem_euclid(2.0) - 1.0).abs());
    let [red, green, blue] = match sector {
        s if s < 1.0 => [chroma, second, 0.0],
        s if s < 2.0 => [second, chroma, 0.0],
        s if s < 3.0 => [0.0, chroma, second],
        s if s < 4.0 => [0.0, second, chroma],
        s if s < 5.0 => [second, 0.0, chroma],
        _ => [chroma, 0.0, second],
    };
    let floor = lightness - chroma / 2.0;
    [red + floor, green + floor, blue + floor]
}

/// The nearest of 0 to 255, a half upwards. The cast clamps what arithmetic pushed outside.
pub(super) fn byte(part: f64) -> u8 {
    (part * 255.0).round() as u8
}
