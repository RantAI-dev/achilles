#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! R6: theme names through the colour maps and the scheme, then `tint`, `shade`, `mod`, `off` and
//! `alpha`.

mod shared;

use achilles_slide_codec::color::{Color, color, color_map, color_scheme};
use achilles_slide_codec::theme::{ColorMap, Palette, Rgba};
use shared::{cases, value};

fn rgb(hex: &str) -> [u8; 3] {
    let byte = |at: usize| u8::from_str_radix(&hex[at..at + 2], 16).unwrap();
    [byte(1), byte(3), byte(5)]
}

fn of(json: &str) -> Color {
    color(&value(&serde_json::from_str(json).unwrap())).unwrap()
}

/// What a colour reads as on a page with no theme.
fn read(json: &str) -> [u8; 3] {
    Palette::default().resolve(&of(json)).unwrap().rgb
}

#[test]
fn every_case_of_the_shared_table() {
    for case in cases("slide-color-cases.json") {
        let name = case["name"].as_str().unwrap();
        let maps: Vec<ColorMap> = ["slideMap", "layoutMap", "masterMap"]
            .iter()
            .filter_map(|key| case.get(*key))
            .map(|map| color_map(&value(map)).unwrap())
            .collect();
        let maps: Vec<&ColorMap> = maps.iter().collect();
        let colors = color_scheme(&value(&case["colors"])).unwrap();
        let palette = Palette::new(&maps, Some(&colors));
        let found = palette.resolve(&color(&value(&case["color"])).unwrap());
        let wanted = Rgba {
            rgb: rgb(case["rgb"].as_str().unwrap()),
            alpha: case["alpha"].as_u64().unwrap() as u32,
        };
        assert_eq!(found, Some(wanted), "{name}");
    }
}

#[test]
fn tint_is_taken_in_linear_light() {
    // 128/255 = 0.501961, linear ((0.501961 + 0.055) / 1.055)^2.4 = 0.215861.
    // Half a tint: 0.215861 * 0.5 + 0.5 = 0.607930, back 1.055 * 0.607930^(1/2.4) - 0.055
    // = 0.802414, times 255 = 204.6.
    assert_eq!(read(r##"{"c":"#808080","tint":50000}"##), [205; 3]);
}

#[test]
fn shade_is_taken_in_linear_light() {
    // 0.215861 * 0.5 = 0.107930, back 0.362249, times 255 = 92.4.
    assert_eq!(read(r##"{"c":"#808080","shade":50000}"##), [92; 3]);
}

#[test]
fn tint_comes_before_shade() {
    // Tint then shade: (0.215861 * 0.5 + 0.5) * 0.5 = 0.303965, back 0.587 * 255 = 149.8. The other
    // way round it is 0.215861 * 0.5 * 0.5 + 0.5 = 0.553965, which is 196.
    assert_eq!(
        read(r##"{"c":"#808080","tint":50000,"shade":50000}"##),
        [150; 3]
    );
}

#[test]
fn mod_and_off_change_the_hsl_lightness() {
    // #C0504D: max 192/255, min 77/255, lightness 269/510 = 0.527451, half of it 0.263725. Each
    // part keeps its share of the room around the middle: red (0.752941 - 0.527451) / 0.472549
    // = 0.477178, and 0.263725 + 0.477178 * 0.263725 = 0.389569, times 255 = 99.3. Green
    // 36.8, blue 35.2.
    assert_eq!(read(r##"{"c":"#C0504D","mod":50000}"##), [0x63, 0x25, 0x23]);
}

#[test]
fn off_is_added_after_mod() {
    // #4F81BD: lightness 268/510 = 0.525490, times 0.4 plus 0.6 = 0.810196 (the other order would
    // give 0.450196). Red (79/255 - 0.525490) / 0.474510 = -0.454545, and 0.810196 - 0.454545
    // * 0.189804 = 0.723922, times 255 = 184.6.
    assert_eq!(
        read(r##"{"c":"#4F81BD","mod":40000,"off":60000}"##),
        [0xB9, 0xCD, 0xE5]
    );
}

#[test]
fn the_lightness_is_of_the_parts_after_tint_and_shade() {
    // #FF0000 shaded to nothing is black, and black lifted by 0.5 is grey: 127.5, upwards.
    assert_eq!(read(r##"{"c":"#FF0000","shade":0,"off":50000}"##), [128; 3]);
}

#[test]
fn near_black_has_no_endless_saturation() {
    // #010000: lightness 0.00196, red at the top of the room and green at the bottom of it. At
    // lightness 0.50196 the whole room is 0.49804: red 1.0, green 0.0039.
    assert_eq!(read(r##"{"c":"#010000","off":50000}"##), [255, 1, 1]);
}

#[test]
fn near_white_has_no_endless_saturation() {
    // #FFFFFE: red and green at the top of the room and blue at the bottom of it. At 0.4 of the
    // lightness, 0.399216, that is 0.798431 and 0: 203.6 and 0.
    assert_eq!(read(r##"{"c":"#FFFFFE","mod":40000}"##), [204, 204, 0]);
}

#[test]
fn a_grey_stays_grey() {
    // 128/255 halved is 64 exactly.
    assert_eq!(read(r##"{"c":"#808080","mod":50000}"##), [64; 3]);
    assert_eq!(read(r##"{"c":"#000000","mod":500000}"##), [0; 3]);
    assert_eq!(read(r##"{"c":"#FFFFFF","mod":50000}"##), [128; 3]);
}

#[test]
fn alpha_leaves_the_parts_and_is_all_without_the_key() {
    let palette = Palette::default();
    let half = palette.resolve(&of(r##"{"c":"#336699","alpha":50000}"##));
    assert_eq!(
        half.unwrap(),
        Rgba {
            rgb: [0x33, 0x66, 0x99],
            alpha: 50_000
        }
    );
    assert_eq!(
        palette.resolve(&of(r##"{"c":"#336699"}"##)).unwrap().alpha,
        100_000
    );
}

#[test]
fn a_theme_name_without_a_scheme_is_no_colour() {
    let palette = Palette::new(&[], None);
    assert_eq!(palette.resolve(&of(r##"{"c":"accent1"}"##)), None);
    assert!(palette.resolve(&of(r##"{"c":"#123456"}"##)).is_some());
}
