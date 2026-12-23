//! What is refused, what never ends the reading, and the same answer every time.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "tests"
)]

mod read_support;

use achilles_office::OfficeError;
use achilles_slide_codec::deck::{Content, RunContent};
use achilles_slide_files::read_pptx;
use read_support::*;

fn too_large(source: &[u8]) -> bool {
    matches!(read_pptx(source), Err(OfficeError::PayloadTooLarge))
}

fn pictures(count: u32) -> Vec<u8> {
    let mut pptx = Pptx::default();
    let targets: Vec<String> = (0..count)
        .map(|n| format!("ppt/media/image{n}.png"))
        .collect();
    for (n, target) in targets.iter().enumerate() {
        pptx.add(target, png(n as u32 + 1, 1));
    }
    let shapes: String = (0..count)
        .map(|n| picture(&format!("rId{}", n + 2)))
        .collect();
    let rels: Vec<Rel<'_>> = targets.iter().map(|t| Rel::Part("image", t)).collect();
    pptx.slide_with("", &shapes, "", &rels);
    pptx.build()
}

#[test]
fn the_201st_picture_is_refused() {
    assert_eq!(read_pptx(&pictures(200)).unwrap().pictures.len(), 200);
    assert!(too_large(&pictures(201)));
}

fn slides(count: usize) -> Vec<u8> {
    let mut pptx = Pptx::default();
    for _ in 0..count {
        pptx.slide("");
    }
    pptx.build()
}

fn paragraphs(count: usize) -> Vec<u8> {
    let body = words(&"<a:p/>".repeat(count));
    one_slide(&shape("", &xfrm([0, 0, 1, 1]), &body))
}

/// Slides whose one body is `runs` letters, bold and not bold in turn: every run costs blocks.
fn alternating(slides: usize, runs: usize) -> Vec<u8> {
    let text: String = (0..runs)
        .map(|n| run(if n % 2 == 0 { r#"b="1""# } else { r#"b="0""# }, "x"))
        .collect();
    let body = shape(
        "",
        &xfrm([0, 0, 1, 1]),
        &words(&format!("<a:p>{text}</a:p>")),
    );
    let mut pptx = Pptx::default();
    for _ in 0..slides {
        pptx.slide(&body);
    }
    pptx.build()
}

#[test]
fn text_is_never_cut() {
    // Two UTF-16 units each.
    let text = "\u{1F600}".repeat(16_383) + "a";
    let (_, deck) = read(&one_slide(&text_box(&[&text])));
    let Content::Text(body) = &element(slide(&deck, 0), 0).content else {
        panic!("a text box");
    };
    assert_eq!(body[0].runs[0].content, RunContent::Text(text.clone()));
    assert!(too_large(&one_slide(&text_box(&[&(text + "b")]))));
}

#[test]
fn a_relationship_loop_ends() {
    let mut pptx = Pptx::default();
    let own = pptx.next_slide();
    let master = "ppt/slideMasters/slideMaster1.xml";
    let looped = pptx
        .writer
        .relate(Some(master), &kind("slideLayout"), master)
        .unwrap();
    // The master as its own layout and a second time its layout; the slide twice and the
    // presentation as a slide.
    pptx.layout_ids = format!(r#"<p:sldLayoutId r:id="{looped}"/><p:sldLayoutId r:id="rId1"/>"#);
    let presentation = "ppt/presentation.xml";
    let again = pptx
        .writer
        .relate(Some(presentation), &kind("slide"), presentation)
        .unwrap();
    pptx.slide_ids =
        format!(r#"<p:sldId id="900" r:id="rId2"/><p:sldId id="901" r:id="{again}"/>"#);
    pptx.slide_with(
        "",
        &(picture("rId2") + &text_box(&["kept"])),
        "",
        &[Rel::Part("image", &own), Rel::Part("notesSlide", &own)],
    );
    let (read, deck) = read(&pptx.build());
    assert_eq!(deck.slides.len(), 1);
    assert_eq!(slide(&deck, 0).page.elements.len(), 1);
    assert_eq!(dropped(&read), [("pictures", 1)]);
}

#[test]
fn an_external_target_is_never_opened() {
    let linked = r#"<p:pic><p:nvPicPr><p:cNvPr id="3" name="p"/></p:nvPicPr><p:blipFill><a:blip r:link="rId2"/></p:blipFill></p:pic>"#;
    let mut pptx = Pptx::default();
    pptx.slide_with(
        "",
        &(linked.to_owned() + &picture("rId2") + &picture("rId7")),
        "",
        &[Rel::External("image", "http://127.0.0.1:9/a.png")],
    );
    let (read, deck) = read(&pptx.build());
    assert!(read.pictures.is_empty());
    assert!(slide(&deck, 0).page.elements.is_empty());
    assert_eq!(dropped(&read), [("pictures", 3)]);
}

fn sample() -> Vec<u8> {
    let geometry = format!(
        r#"{}<a:prstGeom prst="star5"><a:avLst><a:gd name="adj" fmla="val 5"/></a:avLst></a:prstGeom>"#,
        xfrm([1, 2, 3, 4])
    );
    let styled = r#"<a:solidFill><a:schemeClr val="accent1"><a:alpha val="50000"/></a:schemeClr></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:prstDash val="dash"/></a:ln>"#;
    let text = words(&format!(
        r#"<a:p><a:pPr lvl="1"><a:buChar char="x"/></a:pPr>{}{}</a:p>"#,
        run(r#"b="1" sz="1200""#, "a"),
        run(r#"u="sng""#, "b")
    ));
    let mut pptx = Pptx::default();
    pptx.layout = shape(
        r#"<p:ph type="body" idx="1"/>"#,
        &xfrm([0, 0, 5, 5]),
        &words("<a:p/>"),
    );
    pptx.add("ppt/media/image1.png", png(4, 4));
    let shapes = shape("", &format!("{geometry}{styled}"), &text)
        + &shape(r#"<p:ph idx="1"/>"#, "", &text)
        + &picture("rId2");
    pptx.slide_with(
        "",
        &shapes,
        "",
        &[Rel::Part("image", "ppt/media/image1.png")],
    );
    pptx.slide(&text_box(&["second"]));
    pptx.build()
}

/// A small generator of its own, so a failing round can be run again.
struct Seeded(u64);

impl Seeded {
    fn below(&mut self, limit: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        (self.0 >> 33) as usize % limit.max(1)
    }
}
