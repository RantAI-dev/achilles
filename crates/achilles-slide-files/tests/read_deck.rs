//! What a file reads as.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "tests"
)]

mod read_support;

use achilles_slide_codec::color::{Color, ColorBase};
use achilles_slide_codec::deck::{Content, RunContent, Source};
use achilles_slide_codec::paint::{Fill, Link};
use read_support::*;

fn theme(name: &'static str) -> Color {
    Color {
        base: ColorBase::Theme(name),
        tint: None,
        shade: None,
        alpha: None,
        lum_mod: None,
        lum_off: None,
    }
}

#[test]
fn theme_colours_stay_names() {
    let fill = r#"<a:solidFill><a:schemeClr val="accent2"><a:lumMod val="75000"/></a:schemeClr></a:solidFill>"#;
    let styled = r#"<p:style><a:lnRef idx="2"><a:schemeClr val="accent3"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></p:style>"#;
    let geometry = format!(r#"{}<a:prstGeom prst="ellipse"/>"#, xfrm([0, 0, 9, 9]));
    let shapes = [
        shape("", &format!("{geometry}{fill}"), ""),
        shape(
            "",
            &geometry,
            &format!("{styled}{}", words(&format!("<a:p>{}</a:p>", run("", "x")))),
        ),
    ];
    let (_, deck) = read(&one_slide(&shapes.concat()));

    let master = &deck.masters[0];
    assert_eq!(master.colors.as_ref().unwrap()[4], "#000004");
    assert_eq!(master.fonts.as_ref().unwrap().major, "Georgia");
    let slide = slide(&deck, 0);
    let mut own = theme("accent2");
    own.lum_mod = Some(75_000);
    assert_eq!(element(slide, 0).fill.value, Fill::Solid(own));
    let styled = element(slide, 1);
    assert_eq!(styled.fill.value, Fill::Solid(theme("accent1")));
    let Content::Shape(body) = &styled.content else {
        panic!("a shape");
    };
    assert_eq!(body[0].runs[0].style.color.value, theme("lt1"));
}

#[test]
fn one_picture_used_twice_is_listed_once() {
    let mut pptx = Pptx::default();
    let logo = "ppt/media/image1.png";
    let copy = "ppt/media/image2.png";
    pptx.add(logo, png(30, 20));
    pptx.add(copy, png(30, 20));
    pptx.add("ppt/media/image3.svg", b"<svg/>".to_vec());
    for target in [logo, logo, copy] {
        pptx.slide_with("", &picture("rId2"), "", &[Rel::Part("image", target)]);
    }
    let svg = [Rel::Part("image", "ppt/media/image3.svg")];
    pptx.slide_with("", &picture("rId2"), "", &svg);
    let (read, deck) = read(&pptx.build());

    let pictures: Vec<_> = read.pictures.iter().collect();
    assert_eq!(pictures.len(), 1);
    assert_eq!((pictures[0].width, pictures[0].height), (30, 20));
    assert_eq!(pictures[0].part, logo);
    for at in 0..3 {
        let Content::Image(image) = &element(slide(&deck, at), 0).content else {
            panic!("a picture");
        };
        assert_eq!(image.image.as_ref(), Some(&pictures[0].id));
        assert_eq!(
            element(slide(&deck, at), 0).alt.as_deref(),
            Some("a picture")
        );
    }
    assert!(slide(&deck, 3).page.elements.is_empty());
    assert_eq!(dropped(&read), [("pictures", 1)]);
}
