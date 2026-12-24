//! Packages in the shapes that other programs write. Each is built here by hand from what is
//! publicly said of the program, which is named at its test: no file of theirs is in the
//! repository, and none was read.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "tests"
)]

mod read_support;

use achilles_office::ooxml::package_write::PackageWriter;
use achilles_slide_codec::deck::{Content, Element, Paragraph, RunContent, Source};
use read_support::*;

const PRESENTATION: &str = "ppt/presentation.xml";
const MASTER: &str = "ppt/slideMasters/slideMaster1.xml";
const LAYOUT: &str = "ppt/slideLayouts/slideLayout1.xml";
const THEME: &str = "ppt/theme/theme1.xml";
const SLIDE: &str = "ppt/slides/slide1.xml";
const NOTES: &str = "ppt/notesSlides/notesSlide1.xml";
const NOTES_MASTER: &str = "ppt/notesMasters/notesMaster1.xml";

const P14: &str = r#"xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main""#;

/// What differs from one program to the next, beside the parts it adds itself.
#[derive(Default)]
struct Program {
    /// The level styles of `p:defaultTextStyle`, left out when empty.
    defaults: String,
    layout: String,
    slide: String,
    /// What follows the `cSld` of the slide.
    after: String,
    notes: Option<String>,
}

fn add(writer: &mut PackageWriter, name: &str, data: Vec<u8>) {
    writer.add_part(name, "application/xml", data).unwrap();
}

fn link(writer: &mut PackageWriter, from: &str, of: &str, to: &str) -> String {
    let from = (!from.is_empty()).then_some(from);
    writer.relate(from, &kind(of), to).unwrap()
}

/// One master, one layout, one slide and its notes. `extra` adds what a program has beside them,
/// before anything else: parts and relationships stand in the order they are added.
fn package(program: &Program, extra: impl FnOnce(&mut PackageWriter)) -> Vec<u8> {
    let mut writer = PackageWriter::new();
    let writer_ref = &mut writer;
    link(writer_ref, "", "officeDocument", PRESENTATION);
    extra(writer_ref);
    let master = link(writer_ref, PRESENTATION, "slideMaster", MASTER);
    let slide = link(writer_ref, PRESENTATION, "slide", SLIDE);
    let defaults = if program.defaults.is_empty() {
        String::new()
    } else {
        format!(
            "<p:defaultTextStyle>{}</p:defaultTextStyle>",
            program.defaults
        )
    };
    let presentation = format!(
        r#"<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="{master}"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="{slide}"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/>{defaults}"#
    );
    add(
        writer_ref,
        PRESENTATION,
        part("presentation", "", &presentation),
    );

    let layout = link(writer_ref, MASTER, "slideLayout", LAYOUT);
    link(writer_ref, MASTER, "theme", THEME);
    link(writer_ref, LAYOUT, "slideMaster", MASTER);
    let listed = format!(
        r#"<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="{layout}"/></p:sldLayoutIdLst>"#
    );
    add(
        writer_ref,
        MASTER,
        part("sldMaster", "", &(tree("") + &listed)),
    );
    add(
        writer_ref,
        LAYOUT,
        part("sldLayout", "", &tree(&program.layout)),
    );
    add(writer_ref, THEME, theme(""));

    link(writer_ref, SLIDE, "slideLayout", LAYOUT);
    let body = tree(&program.slide) + &program.after;
    add(writer_ref, SLIDE, part("sld", "", &body));
    if let Some(notes) = &program.notes {
        link(writer_ref, SLIDE, "notesSlide", NOTES);
        link(writer_ref, NOTES, "slide", SLIDE);
        add(writer_ref, NOTES, part("notes", "", &tree(notes)));
    }
    writer.write(1 << 28).unwrap()
}

/// A `p:sp` as a program names it. `ph` stands in `p:nvPr`.
fn sp(id: u32, name: &str, ph: &str, properties: &str, rest: &str) -> String {
    format!(
        r#"<p:sp><p:nvSpPr><p:cNvPr id="{id}" name="{name}"/><p:cNvSpPr/><p:nvPr>{ph}</p:nvPr></p:nvSpPr><p:spPr>{properties}</p:spPr>{rest}</p:sp>"#
    )
}

fn said(run_properties: &str, text: &str) -> String {
    words(&format!("<a:p>{}</a:p>", run(run_properties, text)))
}

/// A transition as PowerPoint 2010 and later write an exact length.
fn timed(ms: u32, effect: &str) -> String {
    format!(
        r#"<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice {P14} Requires="p14"><p:transition spd="med" p14:dur="{ms}">{effect}</p:transition></mc:Choice><mc:Fallback><p:transition spd="med">{effect}</p:transition></mc:Fallback></mc:AlternateContent>"#
    )
}

fn notes_body(text: &str) -> String {
    let slide = sp(
        2,
        "Slide Image Placeholder 1",
        r#"<p:ph type="sldImg"/>"#,
        "",
        "",
    );
    let body = sp(
        3,
        "Notes Placeholder 2",
        r#"<p:ph type="body" idx="1"/>"#,
        "",
        &said("", text),
    );
    slide + &body
}

fn lines(paragraphs: &[Paragraph]) -> Vec<String> {
    let text = |paragraph: &Paragraph| {
        let runs = paragraph.runs.iter();
        runs.filter_map(|run| match &run.content {
            RunContent::Text(text) => Some(text.as_str()),
            _ => None,
        })
        .collect()
    };
    paragraphs.iter().map(text).collect()
}

fn body(element: &Element) -> &[Paragraph] {
    match &element.content {
        Content::Text(body) | Content::Shape(body) => body,
        other => panic!("words, not {other:?}"),
    }
}

/// PowerPoint: an exact transition length in a choice (Microsoft Learn, "How to: Add transitions
/// between slides"), creation ids in extension lists ([MS-PPTX] and [MS-ODRAWXML]), and a notes
/// master beside the notes (Microsoft Learn, "Working with notes slides").
#[test]
fn a_package_as_powerpoint_writes_one() {
    let creation = r#"<a:extLst><a:ext uri="{FF2B5EF4-FFF2-40B4-BE49-F238E27FC236}"><a16:creationId xmlns:a16="http://schemas.microsoft.com/office/drawing/2014/main" id="{1}"/></a:ext></a:extLst>"#;
    let title = sp(
        2,
        "Title 1",
        r#"<p:ph type="title"/>"#,
        "",
        &said(r#"lang="en-US" dirty="0""#, "Quarterly review"),
    )
    .replace(
        r#"name="Title 1"/>"#,
        &format!(r#"name="Title 1">{creation}</p:cNvPr>"#),
    );
    let boxed = boxed(&xfrm([0, 0, 100, 100]), &said("", "Draft"));
    let program = Program {
        defaults: r#"<a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr>"#.to_owned(),
        layout: sp(
            2,
            "Title 1",
            r#"<p:ph type="title"/>"#,
            &xfrm([10, 20, 300, 40]),
            "",
        ),
        slide: title + &boxed,
        after: timed(1_200, "<p:fade/>")
            + &format!(
                r#"<p:extLst><p:ext uri="{{BB962C8B-B14F-4D97-AF65-F5344CB8AC3E}}"><p14:creationId {P14} val="1"/></p:ext></p:extLst>"#
            ),
        notes: Some(notes_body("Start with the numbers")),
    };
    let source = package(&program, |writer| {
        link(writer, "", "extended-properties", "docProps/app.xml");
        add(writer, "docProps/app.xml", b"<Properties/>".to_vec());
        link(writer, PRESENTATION, "notesMaster", NOTES_MASTER);
        add(writer, NOTES_MASTER, part("notesMaster", "", &tree("")));
    });
    let (read, deck) = read(&source);

    assert!(read.dropped.is_empty(), "{:?}", read.dropped);
    let slide = slide(&deck, 0);
    assert_eq!(element(slide, 0).placeholder, Some(("title", 0)));
    assert_eq!(element(slide, 0).frame.from, Source::Layout);
    assert_eq!(body(element(slide, 1))[0].runs[0].style.size.value, 1_800);
    assert_eq!(
        (slide.transition.kind, slide.transition.ms),
        ("fade", 1_200)
    );
    assert_eq!(lines(&slide.notes), ["Start with the numbers"]);
}

/// Google Slides: no document properties and shapes named `Google Shape`
/// (tosea.ai/blog/can-turnitin-detect-ai-in-powerpoint, and
/// brightcarbon.com/blog/convert-powerpoint-google-slides). That the size stands at 14 pt in the
/// presentation's defaults and on no run is assumed: no public source for it was found.
#[test]
fn a_package_as_google_slides_writes_one() {
    let name = "Google Shape;55;p13";
    let program = Program {
        defaults: r#"<a:lvl1pPr><a:defRPr sz="1400"/></a:lvl1pPr>"#.to_owned(),
        layout: String::new(),
        slide: sp(
            55,
            name,
            "",
            &xfrm([10, 20, 300, 40]),
            &said(r#"lang="en""#, "Plan"),
        ),
        after: String::new(),
        notes: Some(notes_body("Ask Dana")),
    };
    let (read, deck) = read(&package(&program, |_| {}));

    assert!(read.dropped.is_empty(), "{:?}", read.dropped);
    let slide = slide(&deck, 0);
    let element = element(slide, 0);
    assert_eq!(element.name.as_deref(), Some(name));
    assert_eq!(body(element)[0].runs[0].style.size.value, 1_400);
    assert_eq!(lines(&slide.notes), ["Ask Dana"]);
}

/// Keynote: a slide whose placeholders are of another type than those they take after on the
/// layout, `ctrTitle` over `title` and `subTitle` over `body`
/// (bugs.documentfoundation.org/show_bug.cgi?id=128547, a file of Keynote for iCloud).
#[test]
fn a_package_as_keynote_writes_one() {
    let title = r#"<p:ph type="ctrTitle"/>"#;
    let subtitle = r#"<p:ph type="subTitle" sz="quarter" idx="1"/>"#;
    let on_layout = sp(
        2,
        "Title",
        r#"<p:ph type="title"/>"#,
        &xfrm([10, 20, 300, 40]),
        "",
    ) + &sp(
        3,
        "Body",
        r#"<p:ph type="body" sz="quarter" idx="1"/>"#,
        &xfrm([10, 80, 300, 40]),
        "",
    );
    let program = Program {
        layout: on_layout,
        slide: sp(2, "Title", title, "", &said("", "Offsite"))
            + &sp(3, "Subtitle", subtitle, "", &said("", "June")),
        ..Program::default()
    };
    let (read, deck) = read(&package(&program, |_| {}));

    assert!(read.dropped.is_empty(), "{:?}", read.dropped);
    let slide = slide(&deck, 0);
    let (first, second) = (element(slide, 0), element(slide, 1));
    assert_eq!(first.placeholder, Some(("centerTitle", 0)));
    assert_eq!(second.placeholder, Some(("subtitle", 1)));
    assert_eq!(
        (first.frame.from, first.frame.value),
        (Source::Layout, [10, 20, 300, 40])
    );
    assert_eq!(
        (second.frame.from, second.frame.value),
        (Source::Layout, [10, 80, 300, 40])
    );
    assert_eq!(lines(body(second)), ["June"]);
}

/// LibreOffice: shapes named `PlaceHolder`, an outline placeholder with neither type nor index,
/// its own frame and outline on the slide, and the theme first among the presentation's links
/// (sd/source/filter/eppt/pptx-epptooxml.cxx of LibreOffice).
#[test]
fn a_package_as_libreoffice_writes_one() {
    let properties = format!(
        r#"{}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>"#,
        xfrm([10, 80, 300, 40])
    );
    let number = r#"<a:p><a:fld id="{1}" type="slidenum"><a:rPr/><a:t>1</a:t></a:fld></a:p>"#;
    let program = Program {
        layout: sp(2, "PlaceHolder 1", "<p:ph/>", &properties, ""),
        slide: sp(
            2,
            "PlaceHolder 1",
            "<p:ph/>",
            &properties,
            &said("", "Agenda"),
        ) + &sp(
            3,
            "PlaceHolder 2",
            r#"<p:ph type="sldNum" idx="1"/>"#,
            &properties,
            &words(number),
        ),
        after: timed(750, "<p:fade/>"),
        notes: Some(notes_body("Ten minutes")),
        ..Program::default()
    };
    let source = package(&program, |writer| {
        link(writer, PRESENTATION, "theme", THEME);
    });
    let (read, deck) = read(&source);

    assert!(read.dropped.is_empty(), "{:?}", read.dropped);
    let slide = slide(&deck, 0);
    let outline = element(slide, 0);
    assert_eq!(outline.placeholder, Some(("object", 0)));
    assert_eq!(outline.name.as_deref(), Some("PlaceHolder 1"));
    assert_eq!(lines(body(outline)), ["Agenda"]);
    assert_eq!(element(slide, 1).placeholder, Some(("number", 1)));
    assert_eq!(
        body(element(slide, 1))[0].runs[0].content,
        RunContent::SlideNumber
    );
    assert_eq!((slide.transition.kind, slide.transition.ms), ("fade", 750));
    assert_eq!(lines(&slide.notes), ["Ten minutes"]);
}
