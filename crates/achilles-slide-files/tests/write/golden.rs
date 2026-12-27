//! Three parts as text, small enough to read.

use achilles_slide_codec::deck::Deck;

use crate::support::{Package, deck};

const ROOT: &str = "xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" \
    xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" \
    xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"";
const TREE: &str = "<p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/>\
    </p:nvGrpSpPr><p:grpSpPr/>";

fn small() -> Deck {
    let paragraph = |text: &str| serde_json::json!([{"name": "paragraph", "attrs": {}, "content": [{"text": text, "marks": {}}]}]);
    deck(&serde_json::json!({"pages": {
        "m": {"type": "master", "pos": "V", "bg": {"type": "solid", "color": {"c": "bg1"}},
            "titleStyle": [{"size": 4000}], "elements": {}},
        "a": {"type": "slide", "pos": "A", "elements": {
            "t": {"kind": "text", "pos": "A", "frame": [100, 200, 300, 400], "body": [
                {"name": "paragraph", "attrs": {"align": "right"}, "content": [{"text": "Hello", "marks": {"bold": {}}}]},
            ]},
            "s": {"kind": "shape", "pos": "B", "geom": "ellipse", "name": "Dot", "frame": [1, 2, 3, 4],
                "fill": {"type": "solid", "color": {"c": "accent1"}},
                "stroke": {"type": "solid", "color": {"c": "#000000"}, "width": 12700}, "body": []},
        }},
        "b": {"type": "slide", "pos": "B", "elements": {
            "t": {"kind": "table", "pos": "A", "headerRow": true, "frame": [0, 0, 2000, 500],
                "rows": {"r": {"pos": "A", "size": 500}},
                "cols": {"c": {"pos": "A", "size": 1000}, "d": {"pos": "B", "size": 1000}},
                "cells": {"r:c:n": {"fill": {"type": "solid", "color": {"c": "lt2"}}, "body": paragraph("A")}}},
        }},
    }}))
}

/// The part without its XML declaration.
fn part(package: &Package, name: &str) -> String {
    let text = package.text(name);
    let (declaration, rest) = text.split_once("?>\r\n").unwrap();
    assert!(declaration.starts_with("<?xml"));
    rest.to_owned()
}

#[test]
fn a_slide_with_text_and_a_shape() {
    let package = Package::of(&small());
    let wanted = format!(
        "<p:sld {ROOT}><p:cSld>{TREE}\
<p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"TextBox 1\"/><p:cNvSpPr txBox=\"1\"/><p:nvPr/></p:nvSpPr>\
<p:spPr><a:xfrm><a:off x=\"100\" y=\"200\"/><a:ext cx=\"300\" cy=\"400\"/></a:xfrm><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom></p:spPr>\
<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn=\"r\"/><a:r><a:rPr b=\"1\"/><a:t>Hello</a:t></a:r></a:p></p:txBody></p:sp>\
<p:sp><p:nvSpPr><p:cNvPr id=\"3\" name=\"Dot\"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>\
<p:spPr><a:xfrm><a:off x=\"1\" y=\"2\"/><a:ext cx=\"3\" cy=\"4\"/></a:xfrm><a:prstGeom prst=\"ellipse\"><a:avLst/></a:prstGeom>\
<a:solidFill><a:schemeClr val=\"accent1\"/></a:solidFill><a:ln w=\"12700\"><a:solidFill><a:srgbClr val=\"000000\"/></a:solidFill></a:ln></p:spPr>\
<p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>\
</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"
    );
    assert_eq!(part(&package, "/ppt/slides/slide1.xml"), wanted);
}

#[test]
fn a_table() {
    let package = Package::of(&small());
    let wanted = format!(
        "<p:sld {ROOT}><p:cSld>{TREE}\
<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id=\"2\" name=\"Table 1\"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp=\"1\"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>\
<p:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"2000\" cy=\"500\"/></p:xfrm>\
<a:graphic><a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/table\"><a:tbl><a:tblPr firstRow=\"1\"><a:tableStyleId>{{2D5ABB26-0587-4C30-8999-92F81FD0307C}}</a:tableStyleId></a:tblPr>\
<a:tblGrid><a:gridCol w=\"1000\"/><a:gridCol w=\"1000\"/></a:tblGrid><a:tr h=\"500\">\
<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>A</a:t></a:r></a:p></a:txBody><a:tcPr><a:solidFill><a:schemeClr val=\"lt2\"/></a:solidFill></a:tcPr></a:tc>\
<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p/></a:txBody><a:tcPr/></a:tc>\
</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>\
</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"
    );
    assert_eq!(part(&package, "/ppt/slides/slide2.xml"), wanted);
}

#[test]
fn a_master() {
    let package = Package::of(&small());
    let title: String = (1..=9)
        .map(|level| format!("<a:lvl{level}pPr><a:defRPr sz=\"4000\"/></a:lvl{level}pPr>"))
        .collect();
    let wanted = format!(
        "<p:sldMaster {ROOT}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val=\"bg1\"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>\
{TREE}</p:spTree></p:cSld>\
<p:clrMap bg1=\"lt1\" tx1=\"dk1\" bg2=\"lt2\" tx2=\"dk2\" accent1=\"accent1\" accent2=\"accent2\" accent3=\"accent3\" \
accent4=\"accent4\" accent5=\"accent5\" accent6=\"accent6\" hlink=\"hlink\" folHlink=\"folHlink\"/>\
<p:sldLayoutIdLst><p:sldLayoutId id=\"2147483649\" r:id=\"rId1\"/></p:sldLayoutIdLst>\
<p:txStyles><p:titleStyle>{title}</p:titleStyle><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>"
    );
    assert_eq!(part(&package, "/ppt/slideMasters/slideMaster1.xml"), wanted);
}
