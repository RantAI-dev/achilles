//! Pictures, drawings, text boxes, notes, headers and footers.

use achilles_office::OfficeError;
use achilles_office::docx::{ImportedPicture, PictureKind, read_docx};
use serde_json::{Value, json};

use super::read_support::*;
use super::*;

const FIRST: &str = "/v1/blobs/00000000-0000-0000-0000-000000000001";
const SECOND: &str = "/v1/blobs/00000000-0000-0000-0000-000000000002";

/// The header of a PNG of these sides, which is all the reader looks at.
fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.extend_from_slice(&height.to_be_bytes());
    bytes
}

/// A drawing with the picture of relationship `id`.
fn drawing(kind: &str, id: &str) -> String {
    format!(
        "<w:r><w:drawing><wp:{kind}><wp:extent cx=\"190500\" cy=\"95250\"/>\
         <wp:docPr id=\"1\" name=\"n\" descr=\"A map\" title=\"Map\"/><a:graphic><a:graphicData>\
         <pic:pic><pic:blipFill><a:blip r:embed=\"{id}\"/></pic:blipFill></pic:pic>\
         </a:graphicData></a:graphic></wp:{kind}></w:drawing></w:r>"
    )
}

fn image(src: &str) -> Value {
    json!({ "type": "image", "attrs":
        { "src": src, "alt": "A map", "title": "Map", "width": 20, "height": 10 } })
}

#[test]
fn a_paragraph_with_a_picture_is_split_and_one_part_is_one_picture() {
    let body = [
        wp(
            "",
            &[run("", "before"), drawing("inline", "a"), run("", "after")].concat(),
        ),
        wp("", &drawing("inline", "a")),
        wp("", &drawing("anchor", "b")),
    ]
    .concat();
    let word = Word::new(&body)
        .part("a", "image", "media/a.png", &png(40, 20))
        .part("b", "image", "media/b.bin", b"GIF89a\x03\x00\x02\x00");
    let imported = read(&word);
    assert_eq!(
        slim(&imported.doc),
        json!([
            jp("before"),
            image(FIRST),
            jp("after"),
            image(FIRST),
            image(SECOND)
        ])
    );
    let picture = |src: &str, part: &str, width, height| ImportedPicture {
        src: src.to_owned(),
        part: part.to_owned(),
        width,
        height,
    };
    assert_eq!(
        imported.pictures,
        [
            picture(FIRST, "word/media/a.png", 40, 20),
            picture(SECOND, "word/media/b.bin", 3, 2),
        ]
    );
    // The floating one moved.
    assert_eq!(imported.dropped, left_out(&[("pageLayout", 1)]));
}

#[test]
fn a_written_picture_comes_back() {
    const SRC: &str = "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
    let blocks = json!([
        { "type": "image", "attrs": { "src": SRC, "alt": "A map", "title": "Map",
                                      "width": 20, "height": 10 } },
        node("bulletList", json!([node("listItem", json!([
            { "type": "paragraph" },
            { "type": "image", "attrs": { "src": SRC } },
        ]))])),
    ]);
    let picture = Picture {
        kind: PictureKind::Png,
        data: png(4, 3),
        width: 4,
        height: 3,
    };
    let pictures = BTreeMap::from([(SRC.to_owned(), picture)]);
    let written = write_with(&doc(blocks), pictures);
    let imported = read_docx(&written.bytes).unwrap();
    assert_eq!(imported.dropped, []);
    assert_eq!(imported.pictures.len(), 1);
    let filled = json!({ "type": "image", "attrs": { "src": FIRST, "width": 4, "height": 3 } });
    assert_eq!(
        slim(&imported.doc),
        json!([
            image(FIRST),
            node(
                "bulletList",
                json!([node("listItem", json!([{ "type": "paragraph" }, filled]))])
            ),
        ])
    );
}

#[test]
fn a_picture_the_server_would_refuse_is_left_out() {
    let ids = [
        "svg", "emf", "wide", "flat", "cut", "none", "linked", "outside", "vml",
    ];
    let body: String = ids
        .iter()
        .map(|id| wp("", &drawing("inline", id)))
        .collect();
    let body = body
        .replace("r:embed=\"linked\"", "r:link=\"outside\"")
        .replace(
            "<wp:docPr id=\"1\" name=\"n\" descr=\"A map\" title=\"Map\"/>",
            "",
        );
    let word = Word::new(&body)
        .part("svg", "image", "media/a.svg", b"<svg/>")
        .part("emf", "image", "media/a.emf", &[1, 0, 0, 0, 108, 0, 0, 0])
        .part("wide", "image", "media/wide.png", &png(16_385, 1))
        .part("flat", "image", "media/flat.png", &png(1, 0))
        .part("cut", "image", "media/cut.png", b"\x89PNG\r\n\x1a\n")
        .outside("outside", "https://example.com/a.png")
        .part("vml", "image", "media/ok.png", &png(16_384, 16_384));
    let imported = read(&word);
    assert_eq!(imported.pictures.len(), 1);
    // `none` is missing; `linked` and `outside` are never fetched.
    assert_eq!(
        imported.dropped,
        left_out(&[("externalImages", 2), ("images", 6)])
    );
}

#[test]
fn too_many_or_too_big_pictures_are_refused() {
    let many = |count: usize| {
        let body: String = (0..count)
            .map(|at| wp("", &drawing("inline", &format!("p{at}"))))
            .collect();
        (0..count).fold(Word::new(&body), |word, at| {
            word.part(
                &format!("p{at}"),
                "image",
                &format!("media/{at}.png"),
                &png(1, 1),
            )
        })
    };
    assert_eq!(read(&many(200)).pictures.len(), 200);
    assert_eq!(
        read_docx(&many(201).bytes()),
        Err(OfficeError::PayloadTooLarge)
    );
    let big = |size: usize| {
        let mut bytes = png(1, 1);
        bytes.resize(size, 0);
        Word::new(&wp("", &drawing("inline", "a")))
            .part("a", "image", "media/a.png", &bytes)
            .bytes()
    };
    assert!(read_docx(&big(10 << 20)).is_ok());
    assert_eq!(
        read_docx(&big((10 << 20) + 1)),
        Err(OfficeError::PayloadTooLarge)
    );
    // Together they are held by what a whole document may unpack to.
    let mut bytes = png(1, 1);
    bytes.resize(10 << 20, 0);
    let all = (0..11).fold(Word::new(""), |word, at| {
        word.part(
            &format!("p{at}"),
            "image",
            &format!("media/{at}.png"),
            &bytes,
        )
    });
    assert_eq!(read_docx(&all.bytes()), Err(OfficeError::PayloadTooLarge));
}

#[test]
fn old_vml_pictures_are_read_too() {
    let body = wp(
        "",
        "<w:r><w:pict><v:shape alt=\"A stamp\"><v:imagedata r:id=\"a\"/></v:shape></w:pict></w:r>",
    );
    let word = Word::new(&body).part("a", "image", "media/a.png", &png(1, 1));
    assert_eq!(
        whole(&word),
        json!([{ "type": "image", "attrs": { "src": FIRST, "alt": "A stamp" } }])
    );
}

#[test]
fn text_of_a_box_follows_its_paragraph_and_shapes_and_charts_are_listed() {
    let shape = |content: &str| {
        format!(
            "<w:r><mc:AlternateContent><mc:Choice Requires=\"wps\"><w:drawing><wp:inline>\
             <a:graphic><a:graphicData><wps:wsp>{content}</wps:wsp></a:graphicData></a:graphic>\
             </wp:inline></w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox><w:txbxContent>\
             {}</w:txbxContent></v:textbox></w:pict></mc:Fallback></mc:AlternateContent></w:r>",
            line("the fallback")
        )
    };
    let boxed = shape(&format!(
        "<wps:txbx><w:txbxContent>{}</w:txbxContent></wps:txbx>",
        line("in the box")
    ));
    let chart = "<w:r><w:drawing><wp:inline><a:graphic><a:graphicData \
        uri=\"http://schemas.openxmlformats.org/drawingml/2006/chart\"/></a:graphic></wp:inline>\
        </w:drawing></w:r>";
    let body = [
        wp(
            "",
            &[run("", "around "), boxed, run("", "the box")].concat(),
        ),
        wp("", &[chart, &shape(""), "<w:r><w:object/></w:r>"].concat()),
    ]
    .concat();
    let imported = read(&Word::new(&body));
    assert_eq!(
        slim(&imported.doc),
        json!([jp("around the box"), jp("in the box"), { "type": "paragraph" }])
    );
    assert_eq!(
        imported.dropped,
        left_out(&[
            ("charts", 1),
            ("drawings", 1),
            ("embeddedObjects", 1),
            ("textBoxes", 1),
        ])
    );
}

fn note(kind: &str, id: u32, content: &str) -> String {
    format!("<w:{kind} w:id=\"{id}\">{content}</w:{kind}>")
}

#[test]
fn notes_are_numbered_in_place_and_listed_at_the_end() {
    let reference = |kind: &str, id: u32| format!("<w:r><w:{kind}Reference w:id=\"{id}\"/></w:r>");
    let body = [
        wp("", &[run("", "a"), reference("footnote", 2)].concat()),
        wp(
            "",
            &[
                run("", "b"),
                reference("endnote", 2),
                reference("footnote", 2),
            ]
            .concat(),
        ),
    ]
    .concat();
    let text_of = |content: &str| {
        wp(
            "",
            &[
                "<w:r><w:footnoteRef/></w:r>",
                &run("", &format!(" {content}")),
            ]
            .concat(),
        )
    };
    let footnotes = root(
        "footnotes",
        &[
            format!(
                "<w:footnote w:type=\"separator\" w:id=\"0\">{}</w:footnote>",
                line("separator")
            ),
            note("footnote", 2, &text_of("the foot")),
        ]
        .concat(),
    );
    let endnotes = root("endnotes", &note("endnote", 2, &text_of("the end")));
    let word = Word::new(&body)
        .part("f", "footnotes", "footnotes.xml", footnotes.as_bytes())
        .part("e", "endnotes", "endnotes.xml", endnotes.as_bytes());
    let imported = read(&word);
    assert_eq!(
        slim(&imported.doc),
        json!([
            jp("a[1]"),
            jp("b[2][1]"),
            { "type": "horizontalRule" },
            { "type": "orderedList", "attrs": { "start": 1 }, "content": [
                jitem(json!([jp("the foot")])),
                jitem(json!([jp("the end")])),
            ] },
        ])
    );
    assert_eq!(imported.dropped, left_out(&[("footnotes", 3)]));
}

#[test]
fn headers_and_footers_that_show_something_are_listed() {
    let empty = root("hdr", "<w:p/>");
    let paged = root("ftr", &line("page 1"));
    let word = Word::new(&line("body"))
        .part("h", "header", "header1.xml", empty.as_bytes())
        .part("f", "footer", "footer1.xml", paged.as_bytes());
    let imported = read(&word);
    assert_eq!(slim(&imported.doc), json!([jp("body")]));
    assert_eq!(imported.dropped, left_out(&[("headersFooters", 1)]));
}
