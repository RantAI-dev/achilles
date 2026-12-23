#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Every value rule: the smallest and the largest accepted value, the first refused one on both
//! sides, and the values of the wrong shape.

mod support;

use std::fmt::Debug;

use achilles_slide_codec::color::{color, color_map, color_scheme, fonts};
use achilles_slide_codec::frame::{crop, flip, frame, inset, rotation, slide_size, track_size};
use achilles_slide_codec::ids::{alt, font, id, name, position, split_cell_key};
use achilles_slide_codec::levels::levels;
use achilles_slide_codec::paint::{Link, fill, line, link};
use achilles_slide_codec::props::{
    adjust, ends, fit, image_entry, permille, placeholder, span_to, transition, v_align,
};
use achilles_slide_codec::shapes::{line_shape, shape};
use achilles_slide_codec::text::{Inline, Paragraph, mark};
use achilles_slide_codec::{RuleError, Value, flag};
use support::*;

fn ok<'a, T: Debug>(rule: impl Fn(&'a Value) -> Result<T, RuleError>, values: &'a [Value]) {
    for value in values {
        let result = rule(value);
        assert!(result.is_ok(), "refused {value:?}: {result:?}");
    }
}

fn refused<'a, T: Debug>(
    rule: impl Fn(&'a Value) -> Result<T, RuleError>,
    error: RuleError,
    values: &'a [Value],
) {
    for value in values {
        let result = rule(value);
        assert_eq!(result.as_ref().err(), Some(&error), "{value:?}: {result:?}");
    }
}

fn invalid<'a, T: Debug>(rule: impl Fn(&'a Value) -> Result<T, RuleError>, values: &'a [Value]) {
    refused(rule, RuleError::Invalid, values);
}

fn too_long<'a, T: Debug>(rule: impl Fn(&'a Value) -> Result<T, RuleError>, values: &'a [Value]) {
    refused(rule, RuleError::TooLong, values);
}

#[test]
fn a_flag_is_only_true() {
    ok(flag, &[b(true)]);
    invalid(flag, &others());
    invalid(flag, &[n(1), s("true")]);
}

#[test]
fn an_id_is_1_to_16_characters() {
    ok(id, &[s("a"), s("A-_9"), s("x".repeat(16))]);
    invalid(
        id,
        &[s(""), s("x".repeat(17)), s("a:b"), s("a b"), s("é"), n(1)],
    );
}

#[test]
fn a_cell_key_is_three_ids() {
    assert_eq!(split_cell_key("r1:c1:n1"), Some(("r1", "c1", "n1")));
    for key in ["r1:c1", "r1:c1:n1:x", "r1::n1", "r1:c1:", "r 1:c1:n1"] {
        assert_eq!(split_cell_key(key), None, "{key}");
    }
    let part = "x".repeat(16);
    let longest = format!("{part}:{part}:{part}");
    assert_eq!(split_cell_key(&longest), Some((&*part, &*part, &*part)));
    assert_eq!(split_cell_key(&format!("{longest}x")), None);
}

#[test]
fn a_position_is_1_to_256_characters_and_never_ends_in_0() {
    ok(position, &[s("1"), s("0z"), s("Az09a"), s("z".repeat(256))]);
    invalid(
        position,
        &[s(""), s("0"), s("a0"), s("a-"), s("a b"), s("é"), n(1)],
    );
    too_long(position, &[s("z".repeat(257))]);
}

#[test]
fn a_name_is_1_to_255_units_without_controls() {
    let emoji = |units: usize| "😀".repeat(units / 2);
    ok(name, &[s("a"), s("x".repeat(255)), s(emoji(254) + "x")]);
    invalid(
        name,
        &[s(""), s("a\nb"), s("a\tb"), s("\u{7f}"), s("\u{85}"), n(1)],
    );
    too_long(name, &[s("x".repeat(256)), s(emoji(256))]);
}

#[test]
fn an_alt_text_is_1_to_1024_units_and_takes_no_control_but_the_line_feed() {
    ok(alt, &[s("a"), s("x".repeat(1024)), s("two\nlines")]);
    invalid(alt, &[s(""), n(1)]);
    let controls = [
        "\0", "a\tb", "a\r\nb", "\u{1f}", "\u{7f}", "\u{85}", "\u{9f}",
    ];
    invalid(alt, &controls.map(s));
    too_long(alt, &[s("x".repeat(1025))]);
}

#[test]
fn a_font_is_1_to_64_units_without_controls() {
    ok(font, &[s("A"), s("x".repeat(64)), s("+major"), s("+minor")]);
    invalid(font, &[s(""), s("a\nb"), n(12)]);
    too_long(font, &[s("x".repeat(65))]);
}

#[test]
fn a_colour_has_a_base_and_bounded_changes() {
    let base = || m([("c", s("#a0B1c2"))]);
    ok(color, &[base()]);
    for name in [
        "dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5",
        "accent6", "hlink", "folHlink", "bg1", "tx1", "bg2", "tx2",
    ] {
        ok(color, &[m([("c", s(name))])]);
    }
    invalid(
        color,
        &[
            m([("c", s("#12345"))]),
            m([("c", s("#1234567"))]),
            m([("c", s("123456"))]),
            m([("c", s("#12345g"))]),
            m([("c", s("bg3"))]),
            m([("c", s("red"))]),
            m([("c", n(0))]),
        ],
    );
    for (key, min, max) in [
        ("tint", 0.0, 100_000.0),
        ("shade", 0.0, 100_000.0),
        ("alpha", 0.0, 100_000.0),
        ("mod", 0.0, 1_000_000.0),
        ("off", -100_000.0, 100_000.0),
    ] {
        ok(
            color,
            &[with(&base(), key, n(min)), with(&base(), key, n(max))],
        );
        invalid(
            color,
            &[
                with(&base(), key, n(min - 1.0)),
                with(&base(), key, n(max + 1.0)),
                with(&base(), key, n(1.5)),
                with(&base(), key, n(f64::NAN)),
                with(&base(), key, n(f64::INFINITY)),
                with(&base(), key, s("1")),
                with(&base(), key, Value::Null),
            ],
        );
    }
    invalid(color, &[m([("tint", n(1))]), with(&base(), "hue", n(1))]);
    invalid(color, &others());
}

fn scheme() -> Value {
    m([
        "dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5",
        "accent6", "hlink", "folHlink",
    ]
    .map(|name| (name, s("#102030"))))
}

#[test]
fn a_colour_scheme_has_exactly_the_twelve_names() {
    ok(color_scheme, &[scheme()]);
    invalid(
        color_scheme,
        &[
            without(&scheme(), "dk1"),
            without(&scheme(), "folHlink"),
            with(&scheme(), "bg1", s("#102030")),
            with(&scheme(), "dk1", s("lt1")),
            with(&scheme(), "dk1", s("#1020")),
            with(&without(&scheme(), "dk1"), "bg1", s("#102030")),
        ],
    );
    invalid(color_scheme, &others());
}

#[test]
fn a_colour_map_goes_from_its_keys_to_the_names_of_the_scheme() {
    ok(color_map, &[m([])]);
    for key in [
        "bg1", "tx1", "bg2", "tx2", "accent1", "accent2", "accent3", "accent4", "accent5",
        "accent6", "hlink", "folHlink",
    ] {
        ok(
            color_map,
            &[m([(key, s("dk1"))]), m([(key, s("folHlink"))])],
        );
    }
    invalid(
        color_map,
        &[
            m([("dk1", s("lt1"))]),
            m([("bg1", s("bg1"))]),
            m([("bg1", s("#102030"))]),
            m([("bg1", n(1))]),
        ],
    );
    invalid(color_map, &[Value::Null, l([]), s("")]);
}

#[test]
fn the_fonts_of_a_master_are_two_real_fonts() {
    let both = || m([("major", s("Inter")), ("minor", s("x".repeat(64)))]);
    ok(fonts, &[both()]);
    invalid(
        fonts,
        &[
            without(&both(), "major"),
            without(&both(), "minor"),
            with(&both(), "mono", s("Fira")),
            with(&both(), "major", s("+major")),
            with(&both(), "minor", s("+minor")),
            with(&both(), "major", s("+minor")),
            with(&both(), "major", s("")),
            with(&both(), "major", n(1)),
        ],
    );
    too_long(fonts, &[with(&both(), "major", s("x".repeat(65)))]);
    invalid(fonts, &others());
}

fn red() -> Value {
    m([("c", s("#ff0000"))])
}

fn stop(place: f64) -> Value {
    l([n(place), red()])
}

fn gradient(angle: f64, places: &[f64]) -> Value {
    m([
        ("type", s("gradient")),
        ("angle", n(angle)),
        ("stops", l(places.iter().map(|place| stop(*place)))),
    ])
}

#[test]
fn a_fill_is_none_solid_gradient_or_image() {
    let solid = || m([("type", s("solid")), ("color", red())]);
    let image = || m([("type", s("image")), ("image", s("i1"))]);
    ok(
        fill,
        &[
            m([("type", s("none"))]),
            solid(),
            gradient(0.0, &[0.0, 100_000.0]),
            gradient(21_599_999.0, &[0.0; 10]),
            gradient(0.0, &[50_000.0, 50_000.0]),
            image(),
            with(&image(), "mode", s("stretch")),
            with(&image(), "mode", s("cover")),
            with(&image(), "mode", s("tile")),
            with(&image(), "alpha", n(0)),
            with(&image(), "alpha", n(100_000)),
        ],
    );
    invalid(
        fill,
        &[
            m([("type", s("pattern"))]),
            m([("color", red())]),
            with(&m([("type", s("none"))]), "color", red()),
            without(&solid(), "color"),
            with(&solid(), "alpha", n(1)),
            with(&solid(), "color", s("#ff0000")),
            gradient(-1.0, &[0.0, 1.0]),
            gradient(21_600_000.0, &[0.0, 1.0]),
            gradient(1.5, &[0.0, 1.0]),
            gradient(0.0, &[0.0]),
            gradient(0.0, &[0.0; 11]),
            gradient(0.0, &[2.0, 1.0]),
            gradient(0.0, &[0.0, 100_001.0]),
            gradient(0.0, &[-1.0, 0.0]),
            gradient(0.0, &[0.5, 1.0]),
            gradient(0.0, &[0.0, f64::NAN]),
            without(&gradient(0.0, &[0.0, 1.0]), "angle"),
            without(&gradient(0.0, &[0.0, 1.0]), "stops"),
            with(&gradient(0.0, &[]), "stops", l([stop(0.0), l([n(1)])])),
            with(
                &gradient(0.0, &[]),
                "stops",
                l([stop(0.0), l([n(1), red(), n(1)])]),
            ),
            without(&image(), "image"),
            with(&image(), "image", s("not an id")),
            with(&image(), "mode", s("fit")),
            with(&image(), "alpha", n(100_001)),
            with(&image(), "alpha", n(-1)),
        ],
    );
    invalid(fill, &others());
}

#[test]
fn a_line_style_is_none_or_solid() {
    let solid = |width: f64| m([("type", s("solid")), ("color", red()), ("width", n(width))]);
    ok(
        line,
        &[m([("type", s("none"))]), solid(0.0), solid(20_116_800.0)],
    );
    for dash in ["dash", "dot", "dashDot", "longDash"] {
        ok(line, &[with(&solid(1.0), "dash", s(dash))]);
    }
    invalid(
        line,
        &[
            solid(-1.0),
            solid(20_116_801.0),
            solid(1.5),
            without(&solid(1.0), "color"),
            without(&solid(1.0), "width"),
            with(&solid(1.0), "dash", s("solid")),
            with(&solid(1.0), "cap", s("round")),
            with(&m([("type", s("none"))]), "width", n(1)),
            m([("type", s("double"))]),
        ],
    );
    invalid(line, &others());
}

#[test]
fn a_link_is_a_url_of_docs_or_a_page() {
    let href = |url: &str| m([("href", s(url))]);
    for url in [
        "https://example.com/a",
        "http://example.com",
        "mailto:a@b.c",
        "tel:+62",
        "/docs/1",
        "#top",
    ] {
        ok(link, &[href(url)]);
    }
    let longest = format!("https://a.com/{}", "a".repeat(2048 - 14));
    ok(link, &[href(&longest), m([("page", s("s1"))])]);
    for url in [
        "javascript:alert(1)",
        "//evil.com",
        "ftp://x",
        "example.com",
        "",
    ] {
        invalid(link, &[href(url)]);
    }
    invalid(link, &[href(&format!("{longest}a"))]);
    invalid(
        link,
        &[
            m([("page", s("not an id"))]),
            m([("href", s("#a")), ("page", s("s1"))]),
            m([("href", n(1))]),
            m([]),
        ],
    );
    invalid(link, &others());
}

#[test]
fn a_link_follows_the_url_rule_of_docs_to_the_letter() {
    // Accepted, and stored exactly as written.
    for url in [
        " https://example.com ",
        "\u{1}https://example.com\n",
        "https://exa\tmple.com",
        "ht\ntps:/\r/example.com",
        "HTTP://example.com",
        "MailTo:a@b.c",
        "/",
        "#",
    ] {
        let value = m([("href", s(url))]);
        assert_eq!(link(&value), Ok(Link::Href(url.to_owned())), "{url:?}");
    }
    // 2,048 bytes of the URL as written, before anything is trimmed.
    let longest = format!("https://a.com/{}", "é".repeat((2048 - 14) / 2));
    assert_eq!(longest.len(), 2048);
    assert!(link(&m([("href", s(longest.clone()))])).is_ok());
    for url in [
        "/\\evil",
        "/\t/evil",
        "\\evil",
        "http:example.com",
        "https:/example.com",
        "https:///path",
        "https://\\evil",
        "https://",
        "mailto:",
        "https://exa\u{7}mple.com",
        "https://exa\u{7f}mple.com",
        &format!(" {longest}"),
    ] {
        invalid(link, &[m([("href", s(url))])]);
    }
}

#[test]
fn a_shape_name_and_a_line_name_are_apart() {
    ok(
        shape,
        &[s("rect"), s("lineInv"), s("gear9"), s("chartPlus")],
    );
    ok(line_shape, &[s("straight"), s("curvedConnector5")]);
    invalid(
        shape,
        &[
            s("straight"),
            s("Rect"),
            s("line"),
            s("straightConnector1"),
            s(""),
            n(1),
        ],
    );
    invalid(
        line_shape,
        &[
            s("rect"),
            s("line"),
            s("straightConnector1"),
            s("bentConnector6"),
            n(1),
        ],
    );
}

#[test]
fn a_frame_is_four_whole_numbers() {
    let limit = 51_206_400.0;
    ok(
        frame,
        &[
            nums([-limit, -limit, 0.0, 0.0]),
            nums([limit, limit, limit, limit]),
        ],
    );
    for index in 0..4 {
        let mut low = [0.0; 4];
        let mut high = [0.0; 4];
        low[index] = if index < 2 { -limit - 1.0 } else { -1.0 };
        high[index] = limit + 1.0;
        invalid(frame, &[nums(low), nums(high)]);
        let mut part = [0.0; 4];
        part[index] = 1.5;
        invalid(frame, &[nums(part)]);
        part[index] = f64::NAN;
        invalid(frame, &[nums(part)]);
    }
    invalid(
        frame,
        &[
            nums([0.0; 3]),
            nums([0.0; 5]),
            l([n(0), n(0), n(0), s("0")]),
        ],
    );
    invalid(frame, &others());
}

#[test]
fn a_turn_and_a_flip() {
    ok(rotation, &[n(0), n(21_599_999)]);
    invalid(
        rotation,
        &[n(-1), n(21_600_000), n(0.5), n(f64::NAN), s("0")],
    );
    ok(flip, &[s("h"), s("v"), s("hv")]);
    invalid(flip, &[s("vh"), s(""), b(true)]);
}

#[test]
fn an_inset_is_four_lengths_from_0() {
    ok(inset, &[nums([0.0; 4]), nums([51_206_400.0; 4])]);
    invalid(
        inset,
        &[
            nums([-1.0, 0.0, 0.0, 0.0]),
            nums([0.0, 0.0, 0.0, 51_206_401.0]),
            nums([0.0, 0.5, 0.0, 0.0]),
            nums([0.0; 3]),
            nums([0.0; 5]),
        ],
    );
}

#[test]
fn a_crop_leaves_something_of_the_picture() {
    ok(
        crop,
        &[
            nums([-1_000_000.0; 4]),
            nums([100_000.0, 0.0, -1.0, 0.0]),
            nums([0.0, 100_000.0, 0.0, -1.0]),
            nums([50_000.0, 50_000.0, 49_999.0, 49_999.0]),
        ],
    );
    invalid(
        crop,
        &[
            nums([50_000.0, 0.0, 50_000.0, 0.0]),
            nums([0.0, 50_000.0, 0.0, 50_000.0]),
            nums([100_000.0, 0.0, 0.0, 0.0]),
            nums([100_001.0, 0.0, -100_000.0, 0.0]),
            nums([-1_000_001.0, 0.0, 0.0, 0.0]),
            nums([0.5, 0.0, 0.0, 0.0]),
            nums([0.0; 3]),
            nums([0.0; 5]),
        ],
    );
}

#[test]
fn the_sizes_of_a_slide_and_of_a_row() {
    ok(
        slide_size,
        &[
            nums([914_400.0, 914_400.0]),
            nums([51_206_400.0, 51_206_400.0]),
        ],
    );
    invalid(
        slide_size,
        &[
            nums([914_399.0, 914_400.0]),
            nums([914_400.0, 51_206_401.0]),
            nums([914_400.5, 914_400.0]),
            nums([914_400.0]),
            nums([914_400.0; 3]),
        ],
    );
    ok(track_size, &[n(1), n(51_206_400)]);
    invalid(
        track_size,
        &[n(0), n(51_206_401), n(1.5), n(f64::NAN), s("1")],
    );
}

#[test]
fn a_placeholder_is_a_role_and_an_index() {
    for role in [
        "title",
        "centerTitle",
        "subtitle",
        "body",
        "object",
        "picture",
        "date",
        "footer",
        "number",
    ] {
        ok(
            placeholder,
            &[l([s(role), n(0)]), l([s(role), n(4_294_967_295.0)])],
        );
    }
    invalid(
        placeholder,
        &[
            l([s("body"), n(-1)]),
            l([s("body"), n(4_294_967_296.0)]),
            l([s("body"), n(1.5)]),
            l([s("sidebar"), n(0)]),
            l([s("body")]),
            l([s("body"), n(0), n(0)]),
            l([n(0), s("body")]),
        ],
    );
    invalid(placeholder, &others());
}

#[test]
fn an_adjust_is_1_to_8_whole_numbers() {
    ok(
        adjust,
        &[nums([-2_147_483_648.0]), nums([2_147_483_647.0; 8])],
    );
    invalid(
        adjust,
        &[
            l([]),
            nums([0.0; 9]),
            nums([-2_147_483_649.0]),
            nums([2_147_483_648.0]),
            nums([0.5]),
            l([s("1")]),
        ],
    );
}

#[test]
fn the_ends_of_a_line_and_the_small_choices() {
    for end in ["none", "triangle", "stealth", "diamond", "oval", "arrow"] {
        ok(ends, &[l([s(end), s(end)])]);
    }
    invalid(
        ends,
        &[
            l([s("none")]),
            l([s("none"), s("none"), s("none")]),
            l([s("none"), s("dot")]),
        ],
    );
    ok(v_align, &[s("top"), s("middle"), s("bottom")]);
    invalid(v_align, &[s("center"), s(""), n(0)]);
    ok(permille, &[n(0), n(100_000)]);
    invalid(permille, &[n(-1), n(100_001), n(1.5), n(f64::NAN)]);
}

#[test]
fn a_fit_is_a_word_or_a_scale_and_a_cut() {
    ok(
        fit,
        &[
            s("none"),
            s("grow"),
            nums([1_000.0, 0.0]),
            nums([100_000.0, 100_000.0]),
        ],
    );
    invalid(
        fit,
        &[
            s("shrink"),
            nums([999.0, 0.0]),
            nums([100_001.0, 0.0]),
            nums([1_000.0, -1.0]),
            nums([1_000.0, 100_001.0]),
            nums([1_000.5, 0.0]),
            nums([1_000.0]),
            nums([1_000.0, 0.0, 0.0]),
        ],
    );
    invalid(fit, &others());
}

#[test]
fn an_image_entry_is_a_blob_and_its_sides() {
    let src = "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
    let entry = |src: &str, width: f64, height: f64| l([s(src), n(width), n(height)]);
    ok(
        image_entry,
        &[entry(src, 1.0, 1.0), entry(src, 16_384.0, 16_384.0)],
    );
    invalid(
        image_entry,
        &[
            entry(src, 0.0, 1.0),
            entry(src, 1.0, 16_385.0),
            entry(src, 1.5, 1.0),
            entry(&src.to_uppercase(), 1.0, 1.0),
            entry("https://example.com/a.png", 1.0, 1.0),
            entry(&format!("{src}?x=1"), 1.0, 1.0),
            l([s(src), n(1)]),
            l([s(src), n(1), n(1), n(1)]),
        ],
    );
    invalid(image_entry, &others());
}

#[test]
fn a_transition_has_a_type_and_maybe_a_time() {
    let fade = || m([("type", s("fade"))]);
    for kind in ["none", "fade", "push", "wipe"] {
        ok(transition, &[m([("type", s(kind))])]);
    }
    ok(
        transition,
        &[with(&fade(), "ms", n(100)), with(&fade(), "ms", n(10_000))],
    );
    invalid(
        transition,
        &[
            with(&fade(), "ms", n(99)),
            with(&fade(), "ms", n(10_001)),
            with(&fade(), "ms", n(100.5)),
            with(&fade(), "ms", Value::Null),
            with(&fade(), "speed", n(1)),
            m([("ms", n(500))]),
            m([("type", s("zoom"))]),
        ],
    );
    invalid(transition, &others());
}

#[test]
fn a_merge_names_a_row_and_a_column() {
    ok(span_to, &[l([s("r1"), s("c1")])]);
    invalid(
        span_to,
        &[
            l([s("r1")]),
            l([s("r1"), s("c1"), s("n1")]),
            l([s("r 1"), s("c1")]),
            l([s("r1"), n(1)]),
        ],
    );
}

#[test]
fn level_styles_are_1_to_9_maps() {
    ok(
        levels,
        &[l([m([])]), l((0..9).map(|_| m([("bold", b(false))])))],
    );
    invalid(levels, &[l([]), l((0..10).map(|_| m([]))), l([n(1)])]);
    invalid(levels, &others()[..5]);
    let one = |key: &str, value: Value| l([m([(key, value)])]);
    ok(
        levels,
        &[
            one("size", n(100)),
            one("size", n(400_000)),
            one("font", s("+minor")),
            one("color", red()),
            one("bold", b(true)),
            one("italic", b(false)),
            one("underline", b(true)),
            one("strike", b(false)),
            one("align", s("justify")),
            one("list", s("number")),
            one("bullet", s("•")),
            one("numbering", s("I.")),
            one("indent", n(0)),
            one("hanging", n(51_206_400)),
            one("lineSpacing", n(10_000)),
            one("spaceBefore", n(158_400)),
            one("spaceAfter", n(0)),
        ],
    );
    invalid(
        levels,
        &[
            one("size", n(99)),
            one("size", n(400_001)),
            one("bold", n(1)),
            one("level", n(0)),
            one("start", n(1)),
            one("link", m([("page", s("s1"))])),
            one("align", Value::Null),
            one("indent", n(-1)),
        ],
    );
}

#[test]
fn the_keys_of_one_fill_type_stand_on_no_other() {
    let bases = [
        m([("type", s("none"))]),
        m([("type", s("solid")), ("color", red())]),
        gradient(0.0, &[0.0, 1.0]),
        m([("type", s("image")), ("image", s("i1"))]),
    ];
    let keys = [
        ("solid", "color", red()),
        ("gradient", "angle", n(0)),
        ("gradient", "stops", l([stop(0.0), stop(1.0)])),
        ("image", "image", s("i1")),
        ("image", "mode", s("tile")),
        ("image", "alpha", n(1)),
    ];
    for base in &bases {
        for (owner, key, value) in &keys {
            if *base == with(base, "type", s(*owner)) {
                continue;
            }
            let mixed = with(base, key, value.clone());
            assert_eq!(fill(&mixed), Err(RuleError::Invalid), "{mixed:?}");
        }
    }
}

#[test]
fn a_line_of_style_none_has_no_other_key() {
    let none = m([("type", s("none"))]);
    for (key, value) in [("color", red()), ("width", n(1)), ("dash", s("dot"))] {
        invalid(line, &[with(&none, key, value)]);
    }
}

fn attribute(name: &str, value: &Value) -> Result<Paragraph, RuleError> {
    let mut paragraph = Paragraph::default();
    paragraph.set(name, value)?;
    Ok(paragraph)
}

#[test]
fn a_paragraph_attribute_is_in_its_range() {
    for (key, min, max) in [
        ("level", 0.0, 8.0),
        ("start", 1.0, 32_767.0),
        ("indent", 0.0, 51_206_400.0),
        ("hanging", 0.0, 51_206_400.0),
        ("lineSpacing", 10_000.0, 1_000_000.0),
        ("spaceBefore", 0.0, 158_400.0),
        ("spaceAfter", 0.0, 158_400.0),
    ] {
        let rule = |value: &Value| attribute(key, value);
        ok(rule, &[n(min), n(max), Value::Null]);
        invalid(
            rule,
            &[
                n(min - 1.0),
                n(max + 1.0),
                n(min + 0.5),
                n(f64::NAN),
                s("1"),
            ],
        );
    }
    for (key, words) in [
        ("align", &["left", "center", "right", "justify"][..]),
        ("list", &["none", "bullet", "number"]),
        (
            "numbering",
            &["1.", "1)", "a.", "a)", "A.", "A)", "i.", "I."],
        ),
    ] {
        for word in words {
            ok(|value: &Value| attribute(key, value), &[s(*word)]);
        }
        invalid(
            |value: &Value| attribute(key, value),
            &[s("x"), s(""), n(1)],
        );
    }
    let bullet = |value: &Value| attribute("bullet", value);
    ok(bullet, &[s("-"), s("1234"), s("😀😀")]);
    invalid(bullet, &[s(""), s("\n"), n(1)]);
    too_long(bullet, &[s("12345"), s("😀😀x")]);
    for unknown in ["size", "bold", "color", "nope"] {
        invalid(
            |value: &Value| attribute(unknown, value),
            &[n(100), b(true), Value::Null],
        );
    }
}

#[test]
fn null_makes_each_paragraph_attribute_absent() {
    for (name, good) in [
        ("align", s("right")),
        ("level", n(1)),
        ("list", s("bullet")),
        ("bullet", s("-")),
        ("numbering", s("1)")),
        ("start", n(2)),
        ("indent", n(1)),
        ("hanging", n(1)),
        ("lineSpacing", n(90_000)),
        ("spaceBefore", n(1)),
        ("spaceAfter", n(1)),
    ] {
        let mut paragraph = attribute(name, &good).unwrap();
        assert_ne!(paragraph, Paragraph::default(), "{name}");
        assert_eq!(paragraph.set(name, &Value::Null), Ok(()), "{name}");
        assert_eq!(paragraph, Paragraph::default(), "{name}");
    }
}

#[test]
fn a_mark_is_a_map_and_null_ends_it() {
    for toggle in ["bold", "italic", "underline", "strike"] {
        let rule = |value: &Value| mark(toggle, value);
        ok(
            rule,
            &[
                m([]),
                m([("off", b(false))]),
                m([("off", b(true))]),
                Value::Null,
            ],
        );
        invalid(
            rule,
            &[b(true), s(""), m([("off", n(1))]), m([("on", b(true))])],
        );
    }
    let valued = |value: Value| m([("value", value)]);
    let size = |value: &Value| mark("size", value);
    ok(size, &[valued(n(100)), valued(n(400_000)), Value::Null]);
    invalid(
        size,
        &[
            valued(n(99)),
            valued(n(400_001)),
            valued(n(100.5)),
            n(100),
            m([]),
        ],
    );
    let paint = |value: &Value| mark("color", value);
    ok(paint, &[valued(red())]);
    invalid(
        paint,
        &[red(), valued(s("#ff0000")), with(&valued(red()), "x", n(1))],
    );
    let face = |value: &Value| mark("font", value);
    ok(face, &[valued(s("+major"))]);
    invalid(face, &[valued(s("")), s("Inter")]);
    let to = |value: &Value| mark("link", value);
    ok(
        to,
        &[m([("page", s("s1"))]), m([("href", s("#a"))]), Value::Null],
    );
    invalid(to, &[valued(m([("page", s("s1"))])), m([])]);
    for unknown in ["code", "highlight", "align"] {
        invalid(|value: &Value| mark(unknown, value), &[m([]), Value::Null]);
    }
}

#[test]
fn a_paragraph_holds_text_and_two_elements() {
    assert_eq!(Inline::parse("hardBreak"), Some(Inline::HardBreak));
    assert_eq!(Inline::parse("slideNumber"), Some(Inline::SlideNumber));
    for name in ["paragraph", "br", "image", ""] {
        assert_eq!(Inline::parse(name), None, "{name}");
    }
}
