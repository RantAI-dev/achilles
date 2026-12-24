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
use achilles_slide_codec::paint::Link;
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

#[test]
fn a_deck_over_a_limit_is_refused() {
    assert_eq!(read(&slides(500)).1.slides.len(), 500);
    assert!(too_large(&slides(501)));

    let object = shape("", &xfrm([0, 0, 1, 1]), "");
    assert!(read_pptx(&one_slide(&object.repeat(500))).is_ok());
    assert!(too_large(&one_slide(&object.repeat(501))));

    assert!(read_pptx(&paragraphs(1_000)).is_ok());
    assert!(too_large(&paragraphs(1_001)));
}

/// A package of one slide whose comments part is `comments`.
fn commented(comments: Vec<u8>) -> Vec<u8> {
    let name = "ppt/comments/comment1.xml";
    let mut pptx = Pptx::default();
    // Under the type of a picture the part is stored, not deflated, which in a test build is
    // most of the time, and it stays under the archive's ratio limit.
    pptx.writer
        .add_part(name, "image/x-stored", comments)
        .unwrap();
    pptx.slide_with("", "", "", &[Rel::Part("comments", name)]);
    pptx.build()
}

// Each side of an edge is a test of its own: a part of this size takes a while to read in a test
// build, and apart they run side by side.
fn padded(bytes: usize) -> Vec<u8> {
    let whole = part("cmLst", "", "").len();
    commented(part("cmLst", "", &" ".repeat(bytes - whole)))
}

/// A part with 800,000 attributes and then `more`.
fn attributed(more: &str) -> Vec<u8> {
    let names: String = (0..100).map(|n| format!(r#" a{n}="""#)).collect();
    let full = format!("<p:x{names}/>").repeat(8_000);
    commented(part("cmLst", "", &(full + more)))
}

#[test]
fn an_xml_part_at_its_size_is_read() {
    assert!(read_pptx(&padded(32 << 20)).is_ok());
}

#[test]
fn an_xml_part_over_its_size_is_refused() {
    assert!(too_large(&padded((32 << 20) + 1)));
}

#[test]
fn an_xml_part_at_its_attributes_is_read() {
    assert!(read_pptx(&attributed("")).is_ok());
}

#[test]
fn an_xml_part_over_its_attributes_is_refused() {
    assert!(too_large(&attributed(r#"<p:x a=""/>"#)));
}

#[test]
fn masters_and_layouts_over_a_limit_are_refused() {
    let masters = |count: usize| {
        let mut pptx = Pptx::default();
        for _ in 1..count {
            pptx.add_master(0, "");
        }
        pptx.slide("");
        pptx.build()
    };
    assert_eq!(read(&masters(20)).1.masters.len(), 20);
    assert!(too_large(&masters(21)));

    // The first master has one layout of its own.
    let layouts = |more: usize| {
        let mut pptx = Pptx::default();
        pptx.add_master(more, "");
        pptx.slide("");
        pptx.build()
    };
    assert_eq!(read(&layouts(199)).1.layouts.len(), 200);
    assert!(too_large(&layouts(200)));
}

/// Slides whose one body is `runs` letters, each a run of its own with the properties given for
/// its place.
fn runs(slides: usize, runs: usize, properties: fn(usize) -> &'static str) -> Vec<u8> {
    let letters: Vec<String> = (0..runs).map(|n| run(properties(n), "x")).collect();
    // Short paragraphs: the document is built far faster than from one long one.
    let paragraphs = letters.chunks(100);
    let text: String = paragraphs
        .map(|runs| format!("<a:p>{}</a:p>", runs.concat()))
        .collect();
    let body = shape("", &xfrm([0, 0, 1, 1]), &words(&text));
    let mut pptx = Pptx::default();
    for _ in 0..slides {
        pptx.slide(&body);
    }
    pptx.build()
}

#[test]
fn a_document_with_too_many_blocks_is_refused() {
    // Every mark changes from run to run, so each run costs as many blocks as a run can.
    let turns = |n| {
        if n % 2 == 0 {
            r#"b="1" i="1" u="sng" strike="sngStrike" sz="900""#
        } else {
            r#"b="0" i="0" u="none" strike="noStrike" sz="1000""#
        }
    };
    assert!(read_pptx(&runs(1, 8_000, turns)).is_ok());
    // Under the count of what was read, over the count of the built document.
    assert!(too_large(&runs(4, 12_000, turns)));
    // Over before anything is built.
    assert!(too_large(&runs(4, 13_000, turns)));
    // Runs that look the same are one piece of text, however a program splits them.
    assert!(read_pptx(&runs(4, 13_000, |_| r#"b="1" i="1" sz="900""#)).is_ok());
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
fn an_entity_or_doctype_is_refused() {
    for head in ["<!DOCTYPE p:sld>", r#"<!DOCTYPE p:sld [<!ENTITY x "y">]>"#] {
        let mut pptx = Pptx::default();
        let name = "ppt/comments/comment1.xml";
        pptx.add(name, format!("{head}<p/>").into_bytes());
        pptx.slide_with("", "", "", &[Rel::Part("comments", name)]);
        let result = read_pptx(&pptx.build());
        assert!(matches!(result, Err(OfficeError::UnsafeXml)), "{result:?}");
    }
    let body = text_box(&["&unknown;"]);
    assert!(matches!(
        read_pptx(&one_slide(&body)),
        Err(OfficeError::Invalid | OfficeError::UnsafeXml)
    ));
}

#[test]
fn a_broken_file_is_refused() {
    let mut cut = one_slide("");
    cut.truncate(cut.len() / 2);
    assert!(matches!(read_pptx(&cut), Err(OfficeError::Invalid)));
    let result = read_pptx(&one_slide("<p:sp>"));
    assert!(matches!(result, Err(OfficeError::Invalid)), "{result:?}");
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
        format!(r#"<p:sldId id="900" r:id="rId3"/><p:sldId id="901" r:id="{again}"/>"#);
    let comments = "ppt/comments/comment1.xml";
    pptx.add(comments, part("cmLst", "", "<p:cm/>"));
    pptx.slide_with(
        "",
        &(picture("rId2") + &text_box(&["kept"])),
        "",
        &[
            Rel::Part("image", &own),
            Rel::Part("notesSlide", &own),
            Rel::Part("comments", comments),
            Rel::Part("comments", comments),
        ],
    );
    let (read, deck) = read(&pptx.build());
    assert_eq!(deck.slides.len(), 1);
    assert_eq!(slide(&deck, 0).page.elements.len(), 1);
    assert_eq!(dropped(&read), [("comments", 1), ("images", 1)]);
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
    assert_eq!(dropped(&read), [("images", 3)]);
}

#[test]
fn an_address_inside_the_application_is_not_taken() {
    let ids = ["rId2", "rId3", "rId4", "rId5", "rId6", "rId7"];
    let runs: String = ids
        .iter()
        .map(|id| {
            format!(r#"<a:r><a:rPr><a:hlinkClick r:id="{id}"/></a:rPr><a:t>{id}</a:t></a:r>"#)
        })
        .collect();
    // Longer than an address of a deck may be as it is written, though short once trimmed.
    let padded = format!("https://example.com/{}", " ".repeat(2_048));
    let targets = [
        "/admin",
        "#top",
        " /admin",
        "\t/admin",
        "https://example.com/",
        &padded,
    ];
    let rels: Vec<Rel> = targets
        .iter()
        .map(|target| Rel::External("hyperlink", target))
        .collect();
    let mut pptx = Pptx::default();
    let shapes = boxed(&xfrm([0, 0, 1, 1]), &words(&format!("<a:p>{runs}</a:p>")));
    pptx.slide_with("", &shapes, "", &rels);
    let (read, deck) = read(&pptx.build());

    let Content::Text(body) = &element(slide(&deck, 0), 0).content else {
        panic!("a text box");
    };
    let links: Vec<_> = body[0]
        .runs
        .iter()
        .filter_map(|run| run.link.clone())
        .collect();
    assert_eq!(links, [Link::Href("https://example.com/".to_owned())]);
    assert_eq!(dropped(&read), [("actions", 5)]);
}

/// A table, a transition and the shapes of a notes page, with a number or a name in most places.
fn rich() -> [String; 3] {
    let cell = r#"<a:tc gridSpan="2" rowSpan="2"><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="900"/><a:t>x</a:t></a:r></a:p></a:txBody><a:tcPr marL="1" anchor="ctr"><a:lnL w="1"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:lnL></a:tcPr></a:tc>"#;
    let under =
        r#"<a:tc hMerge="1" vMerge="0"><a:txBody><a:bodyPr/><a:p/></a:txBody><a:tcPr/></a:tc>"#;
    let row = format!(r#"<a:tr h="100">{cell}{under}</a:tr>"#);
    let table = format!(
        r#"<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="t"/><p:nvPr/></p:nvGraphicFramePr><p:xfrm rot="0"><a:off x="1" y="2"/><a:ext cx="3" cy="4"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid><a:gridCol w="10"/><a:gridCol w="10"/></a:tblGrid>{row}{row}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>"#
    );
    let transition = r#"<p:transition spd="slow" advTm="10"><p:wipe dir="l"/></p:transition>"#;
    let notes = shape(
        r#"<p:ph type="body" idx="1"/>"#,
        "",
        &words(r#"<a:p><a:pPr lvl="1"/><a:r><a:rPr b="1"/><a:t>y</a:t></a:r></a:p>"#),
    );
    [table, transition.to_owned(), notes]
}

const NOTES: &str = "ppt/notesSlides/notesSlide1.xml";

/// A slide of these shapes, with this after its shapes and these on its notes page.
fn with_notes(pptx: &mut Pptx, shapes: &str, after: &str, notes: &str, rels: &[Rel<'_>]) {
    pptx.add(NOTES, part("notes", "", &tree(notes)));
    let mut all = vec![Rel::Part("notesSlide", NOTES)];
    for rel in rels {
        all.push(match rel {
            Rel::Part(of, to) => Rel::Part(of, to),
            Rel::External(of, to) => Rel::External(of, to),
        });
    }
    pptx.slide_with("", shapes, after, &all);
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
    let [table, transition, notes] = rich();
    let shapes = shape("", &format!("{geometry}{styled}"), &text)
        + &shape(r#"<p:ph idx="1"/>"#, "", &text)
        + &picture("rId3")
        + &table;
    let image = [Rel::Part("image", "ppt/media/image1.png")];
    with_notes(&mut pptx, &shapes, &transition, &notes, &image);
    pptx.slide(&text_box(&["second"]));
    pptx.build()
}

#[test]
fn the_same_file_gives_the_same_deck() {
    let source = sample();
    let (first, first_deck) = read(&source);
    let (second, second_deck) = read(&source);
    assert_eq!(first_deck, second_deck);
    assert_eq!(first.pictures, second.pictures);
    assert_eq!(first.dropped, second.dropped);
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

#[test]
fn reading_never_panics_on_changed_files() {
    let whole = sample();
    let mut random = Seeded(7);
    for _ in 0..300 {
        let mut bytes = whole.clone();
        for _ in 0..1 + random.below(4) {
            let at = random.below(bytes.len());
            bytes[at] ^= 1 << random.below(8);
        }
        // Every outcome but a panic is right.
        let _ = read_pptx(&bytes);
    }

    let values = [
        "",
        "0",
        "-1",
        "1",
        "99999999999999999999",
        "9223372036854775807",
        "-9223372036854775808",
        "2147483648",
        "rId1",
        "rId99",
        "title",
        "accent9",
        "zz",
        "1e9",
    ];
    let slide = shape(
        r#"<p:ph type="body" idx="1"/>"#,
        r#"<a:xfrm rot="60000" flipH="1"><a:off x="1" y="2"/><a:ext cx="3" cy="4"/></a:xfrm><a:prstGeom prst="rect"/><a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="000000"><a:alpha val="1"/></a:srgbClr></a:gs><a:gs pos="100000"><a:schemeClr val="tx1"/></a:gs></a:gsLst><a:lin ang="90"/></a:gradFill><a:ln w="1"/>"#,
        &words(
            r#"<a:p><a:pPr lvl="1" marL="5" indent="-5"><a:spcBef><a:spcPts val="1"/></a:spcBef></a:pPr><a:r><a:rPr sz="1800" b="1"><a:hlinkClick r:id="rId1"/></a:rPr><a:t>x</a:t></a:r></a:p>"#,
        ),
    );
    let [table, transition, notes] = rich();
    let whole = [slide + &table, transition, notes];
    for _ in 0..600 {
        let mut all = whole.clone();
        // The shapes most often: they hold the most.
        let changed = &mut all[[0, 0, 1, 2][random.below(4)]];
        for _ in 0..1 + random.below(3) {
            let quotes: Vec<usize> = changed.match_indices('"').map(|(at, _)| at).collect();
            let pick = random.below(quotes.len() / 2) * 2;
            let (Some(&from), Some(&to)) = (quotes.get(pick), quotes.get(pick + 1)) else {
                continue;
            };
            changed.replace_range(from + 1..to, values[random.below(values.len())]);
        }
        if random.below(4) == 0 && changed.contains("<a:") {
            // One element less, or one twice.
            let tags: Vec<usize> = changed.match_indices("<a:").map(|(at, _)| at).collect();
            let at = tags[random.below(tags.len())];
            let end = changed[at..].find("/>").map(|end| at + end + 2);
            if let Some(end) = end {
                let node = changed[at..end].to_owned();
                if !node[1..].contains('<') {
                    let twice = random.below(2) == 0;
                    changed.replace_range(at..end, &node.repeat(if twice { 2 } else { 0 }));
                }
            }
        }
        let mut pptx = Pptx::default();
        let [shapes, after, notes] = &all;
        with_notes(&mut pptx, shapes, after, notes, &[]);
        if let Ok(read) = read_pptx(&pptx.build()) {
            // Whatever is stored breaks no rule.
            deck(&read.update);
        }
    }
}
