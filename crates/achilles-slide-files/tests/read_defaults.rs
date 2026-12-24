//! The text defaults of a presentation, which PowerPoint takes over a master's `otherStyle` for
//! text outside a placeholder.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "tests"
)]

mod read_support;

use achilles_slide_codec::deck::{Content, Deck};
use read_support::*;

/// A level of a list of styles, from 1.
fn level(at: u8, size: u32, font: &str) -> String {
    let face = if font.is_empty() {
        String::new()
    } else {
        format!(r#"<a:latin typeface="{font}"/>"#)
    };
    format!(r#"<a:lvl{at}pPr><a:defRPr sz="{size}">{face}</a:defRPr></a:lvl{at}pPr>"#)
}

/// The size and font of the first run of each paragraph of an element of the first slide.
fn looks(deck: &Deck, at: usize) -> Vec<(u32, String)> {
    let body = match &element(slide(deck, 0), at).content {
        Content::Text(body) | Content::Shape(body) => body,
        other => panic!("text, not {other:?}"),
    };
    let styles = body.iter().map(|paragraph| &paragraph.runs[0].style);
    styles
        .map(|style| (style.size.value, style.font.value.clone()))
        .collect()
}

fn paragraphs(levels: u8) -> String {
    let paragraph = |at: u8| format!(r#"<a:p><a:pPr lvl="{at}"/>{}</a:p>"#, run("", "x"));
    words(&(0..levels).map(paragraph).collect::<String>())
}

fn placeholder(kind: &str) -> String {
    let nv = format!(r#"<p:ph type="{kind}" idx="1"/>"#);
    shape(&nv, &xfrm([0, 0, 1, 1]), &paragraphs(1))
}

/// A slide with a text box of four levels, a title and a body.
fn package(defaults: &str, other: &str) -> Deck {
    let mut pptx = Pptx::default();
    pptx.defaults = defaults.to_owned();
    let title = level(1, 4_400, "");
    let body = level(1, 3_200, "");
    pptx.styles = format!(
        "<p:titleStyle>{title}</p:titleStyle><p:bodyStyle>{body}</p:bodyStyle><p:otherStyle>{other}</p:otherStyle>"
    );
    let boxed = boxed(&xfrm([0, 0, 1, 1]), &paragraphs(4));
    pptx.slide(&(boxed + &placeholder("title") + &placeholder("body")));
    read(&pptx.build()).1
}

fn sizes(deck: &Deck) -> Vec<u32> {
    looks(deck, 0).into_iter().map(|(size, _)| size).collect()
}

#[test]
fn the_presentation_wins_over_the_other_style() {
    // They disagree on the first level, agree on the second; the third and the fourth stand in
    // one of them only.
    let defaults = level(1, 2_400, "Arial") + &level(2, 1_600, "") + &level(3, 2_200, "");
    let other = level(1, 1_400, "Tahoma") + &level(2, 1_600, "") + &level(4, 2_000, "");
    let deck = package(&defaults, &other);

    assert_eq!(sizes(&deck), [2_400, 1_600, 2_200, 2_000]);
    assert_eq!(looks(&deck, 0)[0].1, "Arial");
    assert_eq!(looks(&deck, 1)[0].0, 4_400);
    assert_eq!(looks(&deck, 2)[0].0, 3_200);
}

#[test]
fn either_style_alone_is_read() {
    let only = level(1, 2_400, "Arial");
    assert_eq!(
        looks(&package(&only, ""), 0)[0],
        (2_400, "Arial".to_owned())
    );
    assert_eq!(
        looks(&package("", &only), 0)[0],
        (2_400, "Arial".to_owned())
    );
}

#[test]
fn a_date_placeholder_keeps_the_other_style() {
    let mut pptx = Pptx::default();
    pptx.defaults = level(1, 2_400, "Arial");
    pptx.styles = format!("<p:otherStyle>{}</p:otherStyle>", level(1, 1_200, "Arial"));
    pptx.master = placeholder("dt");
    pptx.slide(&placeholder("dt"));
    let (_, deck) = read(&pptx.build());

    assert_eq!(looks(&deck, 0), [(1_200, "Arial".to_owned())]);
}
