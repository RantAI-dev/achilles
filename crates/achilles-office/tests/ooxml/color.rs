//! Values worked out by hand. `lin(c)` is the sRGB transfer function of IEC 61966-2-1 and
//! `srgb(l)` its inverse; a result is `part * 255` rounded once, a half upwards.

use achilles_office::OfficeError;
use achilles_office::ooxml::color::{
    Change, Color, ColorBase, ColorMap, Rgba, SchemeColor, Theme, ThemeSlot,
};
use achilles_office::ooxml::units::{Angle, Percent};
use achilles_office::ooxml::xml_in::{Node, XmlReader, namespace};
use achilles_office::ooxml::xml_out::document;

fn resolve(base: ColorBase, changes: &[Change]) -> Option<Rgba> {
    let color = Color {
        base,
        changes: changes.to_vec(),
    };
    color.resolve(&Theme::default(), &ColorMap::default())
}

/// `[r, g, b]` of an opaque colour after `changes`.
fn changed(rgb: u32, changes: &[Change]) -> u32 {
    let [_, r, g, b] = rgb.to_be_bytes();
    let color = resolve(ColorBase::Srgb([r, g, b]), changes).unwrap();
    assert_eq!(color.alpha, 255);
    u32::from_be_bytes([0, color.red, color.green, color.blue])
}

fn tint(percent: i32) -> Change {
    Change::Tint(Percent::new(percent * 1_000))
}

fn shade(percent: i32) -> Change {
    Change::Shade(Percent::new(percent * 1_000))
}

fn lum_mod(percent: i32) -> Change {
    Change::LumMod(Percent::new(percent * 1_000))
}

fn lum_off(percent: i32) -> Change {
    Change::LumOff(Percent::new(percent * 1_000))
}

#[test]
fn tint_and_shade_work_on_linear_parts() {
    // lin(0) * 0.5 + 0.5 = 0.5; srgb(0.5) = 1.055 * 0.5^(1/2.4) - 0.055 = 0.735357;
    // * 255 = 187.52 -> 188.
    assert_eq!(changed(0x000000, &[tint(50)]), 0xBCBCBC);
    // lin(1) * 0.5 = 0.5, the same value.
    assert_eq!(changed(0xFFFFFF, &[shade(50)]), 0xBCBCBC);
    assert_eq!(changed(0xFFFFFF, &[tint(50)]), 0xFFFFFF);
    assert_eq!(changed(0x000000, &[shade(50)]), 0x000000);
    // lin(128/255) = 0.215861. Tint: 0.607930, srgb 0.802415, * 255 = 204.62 -> 205.
    assert_eq!(changed(0x808080, &[tint(50)]), 0xCDCDCD);
    // Shade: 0.107931, srgb 0.362250, * 255 = 92.37 -> 92.
    assert_eq!(changed(0x808080, &[shade(50)]), 0x5C5C5C);
    // tint 0 is white, shade 0 is black, 100 changes nothing.
    assert_eq!(changed(0x4472C4, &[tint(0)]), 0xFFFFFF);
    assert_eq!(changed(0x4472C4, &[shade(0)]), 0x000000);
    assert_eq!(changed(0x4472C4, &[tint(100), shade(100)]), 0x4472C4);
}

#[test]
fn lum_mod_and_lum_off_work_on_hsl_lightness() {
    // Red is L 0.5, S 1. L 0.25 gives chroma 0.5 on 0: 127.5 -> 128.
    assert_eq!(changed(0xFF0000, &[lum_mod(50)]), 0x800000);
    // L 0.75 gives chroma 0.5 on 0.5: (1, 0.5, 0.5).
    assert_eq!(changed(0xFF0000, &[lum_off(25)]), 0xFF8080);
    // White is L 1: 0.5 -> 127.5 -> 128.
    assert_eq!(changed(0xFFFFFF, &[lum_mod(50)]), 0x808080);
    // Grey 128 is L 128/255: half of it is exactly 64/255.
    assert_eq!(changed(0x808080, &[lum_mod(50)]), 0x404040);
    // File order. 0 * 0.75 + 0.25 = 0.25 -> 63.75 -> 64.
    assert_eq!(changed(0x000000, &[lum_mod(75), lum_off(25)]), 0x404040);
    // (0 + 0.25) * 0.75 = 0.1875 -> 47.81 -> 48.
    assert_eq!(changed(0x000000, &[lum_off(25), lum_mod(75)]), 0x303030);
    // Lightness is held in 0..1.
    assert_eq!(changed(0x4472C4, &[lum_off(200)]), 0xFFFFFF);
    assert_eq!(changed(0x4472C4, &[lum_off(-200)]), 0x000000);
    assert_eq!(changed(0x4472C4, &[lum_mod(100), lum_off(0)]), 0x4472C4);
}

#[test]
fn a_nearly_black_colour_keeps_its_saturation() {
    // Five shades of 0.001% leave red at 1e-25, where L is tiny and S is still 1. Lightness
    // 0.5 with that saturation is pure red. `1 - |2L - 1|` rounds to 0 there.
    let tiny = Change::Shade(Percent::new(1));
    assert_eq!(
        changed(0xFF0000, &[tiny, tiny, tiny, tiny, tiny, lum_off(50)]),
        0xFF0000
    );
}

#[test]
fn alpha_is_rounded_the_same_way() {
    let black = |changes: &[Change]| resolve(ColorBase::Srgb([0; 3]), changes).unwrap().alpha;
    assert_eq!(black(&[]), 255);
    // 0.5 * 255 = 127.5 -> 128, 0.25 * 255 = 63.75 -> 64.
    assert_eq!(black(&[Change::Alpha(Percent::new(50_000))]), 128);
    assert_eq!(black(&[Change::Alpha(Percent::new(25_000))]), 64);
    assert_eq!(black(&[Change::Alpha(Percent::new(i32::MAX))]), 255);
    assert_eq!(black(&[Change::Alpha(Percent::new(i32::MIN))]), 0);
}

fn rgb(base: ColorBase) -> Option<u32> {
    resolve(base, &[]).map(|color| u32::from_be_bytes([0, color.red, color.green, color.blue]))
}

#[test]
fn every_kind_of_colour_resolves() {
    let hsl = |degrees| ColorBase::Hsl {
        hue: Angle::new(degrees * 60_000),
        saturation: Percent::new(100_000),
        luminance: Percent::new(50_000),
    };
    assert_eq!(rgb(hsl(0)), Some(0xFF0000));
    assert_eq!(rgb(hsl(120)), Some(0x00FF00));
    assert_eq!(rgb(hsl(240)), Some(0x0000FF));
    assert_eq!(rgb(hsl(360 + 60)), Some(0xFFFF00));
    // scRGB parts are linear already: srgb(0.5) -> 188.
    let linear = ColorBase::ScRgb {
        red: Percent::new(50_000),
        green: Percent::new(100_000),
        blue: Percent::new(-1),
    };
    assert_eq!(rgb(linear), Some(0xBCFF00));
    for (name, value) in [
        ("black", 0x000000),
        ("white", 0xFFFFFF),
        ("gray", 0x808080),
        ("grey", 0x808080),
        ("dkGray", 0xA9A9A9),
        ("darkGrey", 0xA9A9A9),
        ("ltSlateGrey", 0x778899),
        ("medPurple", 0x9370DB),
        ("mediumPurple", 0x9370DB),
        ("yellowGreen", 0x9ACD32),
    ] {
        assert_eq!(
            rgb(ColorBase::Preset(name.to_owned())),
            Some(value),
            "{name}"
        );
    }
    assert_eq!(rgb(ColorBase::Preset("nope".to_owned())), None);
}

#[test]
fn a_system_colour_takes_its_last_value() {
    let system = |name: &str, last| ColorBase::System {
        name: name.to_owned(),
        last,
    };
    assert_eq!(rgb(system("windowText", Some([1, 2, 3]))), Some(0x010203));
    // Without `lastClr` only the two that every theme uses have a value.
    assert_eq!(rgb(system("windowText", None)), Some(0x000000));
    assert_eq!(rgb(system("window", None)), Some(0xFFFFFF));
    assert_eq!(rgb(system("menu", None)), None);
}

#[test]
fn a_scheme_colour_goes_through_the_map_to_the_theme() {
    let mut theme = Theme::default();
    for (slot, value) in [
        (ThemeSlot::Dk1, 1),
        (ThemeSlot::Lt1, 2),
        (ThemeSlot::Accent1, 3),
        (ThemeSlot::Accent2, 4),
    ] {
        theme.0.insert(slot, [value; 3]);
    }
    let red = |scheme, map: &ColorMap| {
        let color = Color {
            base: ColorBase::Scheme(scheme),
            changes: Vec::new(),
        };
        color.resolve(&theme, map).map(|color| color.red)
    };
    let plain = ColorMap::default();
    assert_eq!(red(SchemeColor::Tx1, &plain), Some(1));
    assert_eq!(red(SchemeColor::Bg1, &plain), Some(2));
    assert_eq!(red(SchemeColor::Accent1, &plain), Some(3));
    // A dark slide master swaps them; `dk1` and `lt1` name the theme itself.
    let mut dark = ColorMap::default();
    dark.0.insert(SchemeColor::Tx1, ThemeSlot::Lt1);
    dark.0.insert(SchemeColor::Accent1, ThemeSlot::Accent2);
    dark.0.insert(SchemeColor::Dk1, ThemeSlot::Lt1);
    assert_eq!(red(SchemeColor::Tx1, &dark), Some(2));
    assert_eq!(red(SchemeColor::Accent1, &dark), Some(4));
    assert_eq!(red(SchemeColor::Dk1, &dark), Some(1));
    // No slot in the theme, and the placeholder colour, have no value here.
    assert_eq!(red(SchemeColor::Hlink, &plain), None);
    assert_eq!(red(SchemeColor::PhClr, &plain), None);
}

fn read(inner: &str) -> Result<Option<Color>, OfficeError> {
    let xml = format!(r#"<r xmlns:d="{}">{inner}<next/></r>"#, namespace::DRAWING);
    let mut reader = XmlReader::new(xml.as_bytes(), &[])?;
    reader.next_node()?;
    let Node::Start(element) = reader.next_node()? else {
        panic!("no element");
    };
    let color = Color::read(&mut reader, &element)?;
    if color.is_some() {
        // The whole element was consumed.
        let Node::Start(next) = reader.next_node()? else {
            panic!("expected <next/>");
        };
        assert_eq!(next.local_name(), "next");
    }
    Ok(color)
}

#[test]
fn colours_read_with_their_changes_in_order() {
    let color = read(
        r#"<d:schemeClr val="accent6"><d:lumMod val="75%"/><d:satMod val="1"/><x/><d:alpha val="5000"><d:y/></d:alpha><d:lumOff val="25000"/><d:tint val="1"/><d:shade val="2"/></d:schemeClr>"#,
    )
    .unwrap()
    .unwrap();
    assert_eq!(color.base, ColorBase::Scheme(SchemeColor::Accent6));
    assert_eq!(
        color.changes,
        [
            lum_mod(75),
            Change::Alpha(Percent::new(5_000)),
            lum_off(25),
            Change::Tint(Percent::new(1)),
            Change::Shade(Percent::new(2)),
        ]
    );
    assert_eq!(read(r#"<d:gradFill/>"#), Ok(None));
    assert_eq!(read(r#"<srgbClr val="FF0000"/>"#), Ok(None), "no namespace");
    for bad in [
        r#"<d:srgbClr/>"#,
        r#"<d:srgbClr val="FF00"/>"#,
        r#"<d:srgbClr val="+F0000"/>"#,
        r#"<d:srgbClr val="éééééé"/>"#,
        r#"<d:schemeClr val="accent7"/>"#,
        r#"<d:prstClr val="nope"/>"#,
        r#"<d:hslClr hue="0" sat="0"/>"#,
        r#"<d:srgbClr val="FF0000"><d:tint/></d:srgbClr>"#,
    ] {
        assert_eq!(read(bad), Err(OfficeError::Invalid), "{bad}");
    }
}

#[test]
fn colours_write_and_read_back() {
    let changes = vec![tint(40), shade(30), lum_mod(20), lum_off(10)];
    for base in [
        ColorBase::Srgb([0x0A, 0xB0, 0xFF]),
        ColorBase::Scheme(SchemeColor::FolHlink),
        ColorBase::System {
            name: "windowText".to_owned(),
            last: Some([0, 0, 0]),
        },
        ColorBase::System {
            name: "window".to_owned(),
            last: None,
        },
        ColorBase::Preset("dkBlue".to_owned()),
        ColorBase::Hsl {
            hue: Angle::new(5),
            saturation: Percent::new(6),
            luminance: Percent::new(7),
        },
        ColorBase::ScRgb {
            red: Percent::new(1),
            green: Percent::new(2),
            blue: Percent::new(3),
        },
    ] {
        let color = Color {
            base,
            changes: changes.clone(),
        };
        let bytes = document("a:r", &[("xmlns:a", namespace::DRAWING)], |writer| {
            color.write(writer);
            Ok(())
        })
        .unwrap();
        let mut reader = XmlReader::new(&bytes, &[]).unwrap();
        reader.next_node().unwrap();
        let Node::Start(element) = reader.next_node().unwrap() else {
            panic!("no colour");
        };
        assert_eq!(Color::read(&mut reader, &element), Ok(Some(color)));
    }
}
