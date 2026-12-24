//! What the notes and the transition of a slide read as.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "tests"
)]

mod read_support;

use achilles_office::OfficeError;
use achilles_slide_codec::deck::{Paragraph, RunContent, Transition};
use achilles_slide_codec::paint::Link;
use achilles_slide_files::read_pptx;
use read_support::*;

const NOTES: &str = "ppt/notesSlides/notesSlide1.xml";

fn placeholder(kind: &str, text: &str) -> String {
    let words = words(&format!("<a:p>{}</a:p>", run("", text)));
    shape(&format!(r#"<p:ph type="{kind}" idx="1"/>"#), "", &words)
}

fn notes_page(shapes: &str) -> Vec<u8> {
    part("notes", "", &tree(shapes))
}

fn lines(notes: &[Paragraph]) -> Vec<String> {
    let text = |paragraph: &Paragraph| {
        let runs = paragraph.runs.iter();
        runs.filter_map(|run| match &run.content {
            RunContent::Text(text) => Some(text.as_str()),
            _ => None,
        })
        .collect()
    };
    notes.iter().map(text).collect()
}

#[test]
fn notes_are_read() {
    let paragraphs = format!(
        r#"<a:p>{}</a:p><a:p><a:pPr lvl="1"/><a:r><a:rPr><a:hlinkClick r:id="rId1"/></a:rPr><a:t>the plan</a:t></a:r></a:p>"#,
        run(r#"b="1""#, "Say this")
    );
    let body = shape(r#"<p:ph type="body" idx="1"/>"#, "", &words(&paragraphs));
    let beside = placeholder("sldNum", "7")
        + r#"<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp>"#;
    let mut pptx = Pptx::default();
    pptx.add(NOTES, notes_page(&(beside + &body)));
    pptx.writer
        .relate_external(Some(NOTES), &kind("hyperlink"), "https://example.com/plan")
        .unwrap();
    pptx.slide_with("", "", "", &[Rel::Part("notesSlide", NOTES)]);
    pptx.slide("");
    let (read, deck) = read(&pptx.build());

    assert!(read.dropped.is_empty(), "{:?}", read.dropped);
    let notes = &slide(&deck, 0).notes;
    assert_eq!(lines(notes), ["Say this", "the plan"]);
    assert_eq!(notes[1].level, 1);
    let plan = Link::Href("https://example.com/plan".to_owned());
    assert_eq!(notes[1].runs[0].link, Some(plan));
    assert_eq!(lines(&slide(&deck, 1).notes), [""]);
}

#[test]
fn what_a_notes_page_holds_beside_its_body_is_counted() {
    let extra = boxed(
        &xfrm([0, 0, 1, 1]),
        &words(&format!("<a:p>{}</a:p>", run("", "aside"))),
    );
    let empty = boxed(&xfrm([0, 0, 1, 1]), &words("<a:p/>"));
    let shapes = placeholder("body", "first")
        + &placeholder("body", "second")
        + &extra
        + &empty
        + &picture("rId1");
    let mut pptx = Pptx::default();
    pptx.add(NOTES, notes_page(&shapes));
    // Two slides name one page, which belongs to the first.
    pptx.slide_with("", "", "", &[Rel::Part("notesSlide", NOTES)]);
    pptx.slide_with("", "", "", &[Rel::Part("notesSlide", NOTES)]);
    let (read, deck) = read(&pptx.build());

    assert_eq!(lines(&slide(&deck, 0).notes), ["first"]);
    assert_eq!(lines(&slide(&deck, 1).notes), [""]);
    assert_eq!(dropped(&read), [("notes", 1), ("other", 3)]);
}

/// A transition as PowerPoint 2010 writes one: the exact length in the choice.
fn newer(choice: &str, fallback: &str) -> String {
    format!(
        r#"<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" Requires="p14">{choice}</mc:Choice><mc:Fallback>{fallback}</mc:Fallback></mc:AlternateContent>"#
    )
}

fn transitions(all: &[String]) -> (Vec<Transition>, Vec<(String, u64)>) {
    let mut pptx = Pptx::default();
    for transition in all {
        pptx.slide_with("", "", transition, &[]);
    }
    let (read, deck) = read(&pptx.build());
    let dropped = dropped(&read).into_iter();
    (
        deck.slides.iter().map(|slide| slide.transition).collect(),
        dropped
            .map(|(key, count)| (key.to_owned(), count))
            .collect(),
    )
}

#[test]
fn the_four_transitions_are_read() {
    let exact = r#"<p:transition spd="slow" p14:dur="2000"><p:push dir="l"/></p:transition>"#;
    let older = r#"<p:transition spd="slow"><p:push/></p:transition>"#;
    let (read, dropped) = transitions(&[
        r#"<p:transition spd="slow"><p:fade/></p:transition>"#.to_owned(),
        newer(exact, older),
        "<p:transition><p:wipe/></p:transition>".to_owned(),
        r#"<p:transition spd="med"/>"#.to_owned(),
        r#"<p:transition spd="med"><p:fade/></p:transition>"#.to_owned(),
        newer(
            r#"<p:transition p14:dur="90000"><p:fade/></p:transition>"#,
            "<p:transition><p:fade/></p:transition>",
        ),
    ]);

    let read: Vec<_> = read.iter().map(|t| (t.kind, t.ms)).collect();
    assert_eq!(
        read,
        [
            ("fade", 1_000),
            ("push", 2_000),
            ("wipe", 500),
            ("none", 500),
            ("fade", 750),
            ("fade", 10_000)
        ]
    );
    assert!(dropped.is_empty(), "{dropped:?}");
}

#[test]
fn what_a_transition_cannot_hold_is_counted() {
    let vortex = r#"<p:transition p14:dur="1500"><p14:vortex/></p:transition>"#;
    let (read, dropped) = transitions(&[
        newer(vortex, "<p:transition><p:fade/></p:transition>"),
        "<p:transition><p:cover/></p:transition>".to_owned(),
        r#"<p:transition><p:wipe dir="u"/></p:transition>"#.to_owned(),
        r#"<p:transition advTm="3000"><p:fade/></p:transition>"#.to_owned(),
        r#"<p:transition><p:fade/><p:sndAc/></p:transition>"#.to_owned(),
    ]);

    let kinds: Vec<_> = read.iter().map(|t| t.kind).collect();
    assert_eq!(kinds, ["none", "none", "wipe", "fade", "fade"]);
    assert_eq!(
        dropped,
        [("media".to_owned(), 1), ("transitions".to_owned(), 4)]
    );
}

#[test]
fn notes_over_a_limit_are_refused() {
    let of = |paragraphs: usize| {
        let body = shape(
            r#"<p:ph type="body" idx="1"/>"#,
            "",
            &words(&"<a:p/>".repeat(paragraphs)),
        );
        let mut pptx = Pptx::default();
        pptx.add(NOTES, notes_page(&body));
        pptx.slide_with("", "", "", &[Rel::Part("notesSlide", NOTES)]);
        pptx.build()
    };
    assert_eq!(slide(&read(&of(1_000)).1, 0).notes.len(), 1_000);
    assert!(matches!(
        read_pptx(&of(1_001)),
        Err(OfficeError::PayloadTooLarge)
    ));
}

#[test]
fn a_length_of_any_number_is_held_or_left() {
    let lengths = ["99999999999999999999", "-3", "1", "", "soon"].map(|length| {
        format!(
            r#"<p:transition spd="fast" dur="{length}" advTm="{length}"><p:fade/></p:transition>"#
        )
    });
    let (read, _) = transitions(&lengths);

    let read: Vec<_> = read.iter().map(|t| t.ms).collect();
    assert_eq!(read, [500, 100, 100, 500, 500]);
}

#[test]
fn notes_count_what_a_box_counts() {
    let words = format!(
        r#"<p:txBody><a:bodyPr/><a:lstStyle><a:lvl1pPr><a:defRPr sz="900"/></a:lvl1pPr></a:lstStyle><a:p><a:pPr><a:buBlip><a:blip r:embed="rId9"/></a:buBlip></a:pPr>{}</a:p></p:txBody>"#,
        run(r#"cap="all""#, "loud")
    );
    let body = shape(r#"<p:ph type="body" idx="1"/>"#, "", &words);
    let mut pptx = Pptx::default();
    pptx.add(NOTES, notes_page(&body));
    pptx.slide_with("", "", "", &[Rel::Part("notesSlide", NOTES)]);
    let (read, deck) = read(&pptx.build());

    assert_eq!(lines(&slide(&deck, 0).notes), ["loud"]);
    // A deck gives notes no list styles of their own.
    assert_eq!(
        dropped(&read),
        [("images", 1), ("other", 1), ("textEffects", 1)]
    );
}
