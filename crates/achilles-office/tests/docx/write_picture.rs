//! Image blocks and their media parts.

use achilles_office::docx::{Dropped, PictureKind};
use serde_json::{Value, json};

use super::*;

const ONE: &str = "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
const TWO: &str = "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d91";

fn picture(kind: PictureKind, data: &[u8], width: u32, height: u32) -> Picture {
    Picture {
        kind,
        data: data.to_vec(),
        width,
        height,
    }
}

fn pictures(of: &[(&str, Picture)]) -> BTreeMap<String, Picture> {
    of.iter()
        .map(|(src, picture)| ((*src).to_owned(), picture.clone()))
        .collect()
}

fn image(attrs: Value) -> Value {
    json!({ "type": "image", "attrs": attrs })
}

/// The size in the file of one image node, over a picture of `width` by `height` pixels.
fn extent(attrs: Value, width: u32, height: u32) -> (u64, u64) {
    let written = write_with(
        &doc(json!([image(attrs)])),
        pictures(&[(ONE, picture(PictureKind::Png, b"png", width, height))]),
    );
    let xml = body_of(&written);
    let (_, rest) = xml.split_once("<wp:extent cx=\"").unwrap();
    let (wide, rest) = rest.split_once("\" cy=\"").unwrap();
    let (high, _) = rest.split_once('"').unwrap();
    assert!(xml.contains(&format!("<a:ext cx=\"{wide}\" cy=\"{high}\"/>")));
    (wide.parse().unwrap(), high.parse().unwrap())
}

#[test]
fn an_image_is_an_inline_drawing_of_its_media_part() {
    let written = write_with(
        &doc(json!([image(
            json!({ "src": ONE, "alt": "A cat", "title": "Cat" })
        )])),
        pictures(&[(ONE, picture(PictureKind::Png, b"png bytes", 20, 10))]),
    );
    let size = "cx=\"190500\" cy=\"95250\"";
    assert_eq!(
        body_of(&written),
        format!(
            "<w:p><w:r><w:drawing>\
             <wp:inline distT=\"0\" distB=\"0\" distL=\"0\" distR=\"0\">\
             <wp:extent {size}/>\
             <wp:docPr id=\"1\" name=\"Picture 1\" descr=\"A cat\" title=\"Cat\"/>\
             <wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect=\"1\"/>\
             </wp:cNvGraphicFramePr><a:graphic>\
             <a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/picture\">\
             <pic:pic><pic:nvPicPr><pic:cNvPr id=\"0\" name=\"image1.png\"/><pic:cNvPicPr/>\
             </pic:nvPicPr><pic:blipFill><a:blip r:embed=\"rId2\"/>\
             <a:stretch><a:fillRect/></a:stretch></pic:blipFill>\
             <pic:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext {size}/></a:xfrm>\
             <a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom></pic:spPr>\
             </pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>"
        )
    );
    assert_eq!(parts(&written.bytes)["word/media/image1.png"], b"png bytes");
    assert_eq!(written.dropped, []);
}

#[test]
fn an_image_takes_its_size_from_the_node_and_else_from_the_pixels() {
    let px = 9_525;
    assert_eq!(extent(json!({ "src": ONE }), 40, 30), (40 * px, 30 * px));
    let both = json!({ "src": ONE, "width": 100, "height": 100 });
    assert_eq!(extent(both, 40, 30), (100 * px, 100 * px));
    // One side keeps the shape of the picture.
    let wide = json!({ "src": ONE, "width": 80 });
    assert_eq!(extent(wide, 40, 30), (80 * px, 60 * px));
    let high = json!({ "src": ONE, "height": 60 });
    assert_eq!(extent(high, 40, 30), (80 * px, 60 * px));
}

#[test]
fn a_wide_image_is_scaled_down_to_the_text_width() {
    assert_eq!(
        extent(json!({ "src": ONE }), 1_000, 500),
        (5_731_510, 2_865_755)
    );
    // The largest numbers there are stay in range.
    let largest = json!({ "src": ONE, "width": 10_000, "height": 10_000 });
    assert_eq!(extent(largest, u32::MAX, 1), (5_731_510, 5_731_510));
    let (wide, high) = extent(json!({ "src": ONE }), u32::MAX, u32::MAX);
    assert_eq!((wide, high), (5_731_510, 5_731_510));
    assert_eq!(extent(json!({ "src": ONE }), 0, 0), (9_525, 9_525));
}

#[test]
fn a_tall_image_is_scaled_down_to_the_text_height() {
    assert_eq!(
        extent(json!({ "src": ONE }), 500, 2_000),
        (2_215_832, 8_863_330)
    );
    assert_eq!(extent(json!({ "src": ONE }), 1, u32::MAX), (1, 8_863_330));
}

#[test]
fn one_source_used_twice_is_one_media_part() {
    let written = write_with(
        &doc(json!([
            image(json!({ "src": ONE })),
            image(json!({ "src": TWO })),
            image(json!({ "src": ONE })),
        ])),
        pictures(&[
            (ONE, picture(PictureKind::Jpeg, b"jpeg", 1, 1)),
            (TWO, picture(PictureKind::Gif, b"gif", 1, 1)),
        ]),
    );
    let parts = parts(&written.bytes);
    let media: Vec<&String> = parts
        .keys()
        .filter(|name| name.starts_with("word/media/"))
        .collect();
    assert_eq!(media, ["word/media/image1.jpeg", "word/media/image2.gif"]);
    let body = body_of(&written);
    let embeds: Vec<&str> = body
        .split("r:embed=\"")
        .skip(1)
        .map(|rest| rest.split('"').next().unwrap())
        .collect();
    assert_eq!(embeds, ["rId2", "rId3", "rId2"]);
    // Every drawing has an id of its own.
    for id in 1..=3 {
        assert!(body.contains(&format!("<wp:docPr id=\"{id}\"")), "{body}");
    }
    let types = String::from_utf8(parts["[Content_Types].xml"].clone()).unwrap();
    assert!(types.contains("<Default Extension=\"jpeg\" ContentType=\"image/jpeg\"/>"));
    assert!(types.contains("<Default Extension=\"gif\" ContentType=\"image/gif\"/>"));
}

#[test]
fn an_image_without_its_picture_is_left_out_and_counted() {
    // A cell it leaves empty still has its paragraph.
    let cell = json!({ "type": "tableCell", "content": [image(json!({ "src": ONE }))] });
    let table = node("table", json!([node("tableRow", json!([cell]))]));
    assert!(body(json!([table])).contains("</w:tcPr><w:p/></w:tc>"));
    let written = write(&doc(json!([
        para("a"),
        image(json!({ "src": ONE })),
        image(json!({ "src": ONE })),
        para("b"),
    ])));
    assert_eq!(body_of(&written), [p("a"), p("b")].concat());
    assert_eq!(
        written.dropped,
        [Dropped {
            feature: "images",
            count: 2
        }]
    );
}
