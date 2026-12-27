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
use achilles_slide_codec::paint::{Fill, Line, Link};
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
fn a_title_without_a_position_takes_the_layouts() {
    let title = r#"<p:ph type="title"/>"#;
    let mut pptx = Pptx::default();
    pptx.layout = shape(title, &xfrm([10, 20, 3000, 4000]), &words("<a:p/>"));
    pptx.slide(&shape(
        title,
        "",
        &words(&format!("<a:p>{}</a:p>", run("", "Plan"))),
    ));
    let (_, deck) = read(&pptx.build());

    let element = element(slide(&deck, 0), 0);
    assert_eq!(element.placeholder, Some(("title", 0)));
    assert_eq!(element.frame.from, Source::Layout);
    assert_eq!(element.frame.value, [10, 20, 3000, 4000]);
    assert_eq!(deck.layouts[0].page.elements[0].frame.from, Source::Own);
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
fn a_slide_keeps_what_it_sets_over_its_layout() {
    let background = r#"<p:bg><p:bgPr><a:gradFill><a:gsLst><a:gs pos="100000"><a:srgbClr val="FFFFFF"/></a:gs><a:gs pos="0"><a:schemeClr val="bg2"/></a:gs></a:gsLst><a:lin ang="5400000"/></a:gradFill></p:bgPr></p:bg>"#;
    let mut pptx = Pptx::default();
    let rest = r#"<p:clrMapOvr><a:overrideClrMapping bg1="dk1" tx1="lt1"/></p:clrMapOvr>"#;
    pptx.slide_with(r#"show="0" showMasterSp="0""#, "", rest, &[]);
    let (_, deck) = read(&pptx.build());
    let first = slide(&deck, 0);
    assert!(first.hidden && first.hide_parent);
    assert_eq!(first.page.bg.from, Source::Default);

    let mut pptx = Pptx::default();
    pptx.background = background.to_owned();
    pptx.slide("");
    let (_, deck) = read_support::read(&pptx.build());
    assert_eq!(slide(&deck, 0).page.bg.from, Source::Own);
    let Fill::Gradient { angle, stops } = &slide(&deck, 0).page.bg.value else {
        panic!("a gradient");
    };
    assert_eq!(*angle, 5_400_000);
    assert_eq!(stops[0], (0, theme("bg2")));
}

#[test]
fn what_is_not_read_yet_is_counted() {
    let table = r#"<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="t"/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="1" cy="1"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl/></a:graphicData></a:graphic></p:graphicFrame>"#;
    let said = "ppt/notesSlides/notesSlide1.xml";
    let silent = "ppt/notesSlides/notesSlide2.xml";
    let body = r#"<p:ph type="body" idx="1"/>"#;
    let notes = |text: &str| part("notes", "", &tree(&shape(body, "", &words(text))));
    let mut pptx = Pptx::default();
    pptx.add(said, notes(&format!("<a:p>{}</a:p>", run("", "say this"))));
    pptx.add(silent, notes("<a:p/>"));
    let fade = "<p:transition><p:fade/></p:transition>";
    pptx.slide_with("", table, fade, &[Rel::Part("notesSlide", said)]);
    pptx.slide_with("", "", "", &[Rel::Part("notesSlide", silent)]);
    let (read, deck) = read(&pptx.build());

    assert_eq!(
        dropped(&read),
        [("notes", 1), ("tables", 1), ("transitions", 1)]
    );
    assert!(slide(&deck, 0).page.elements.is_empty());
    assert_eq!(slide(&deck, 0).transition.kind, "none");
    assert!(slide(&deck, 0).notes[0].runs.is_empty());
}

#[test]
fn a_link_to_a_slide_finds_it() {
    let jump = r#"<a:hlinkClick r:id="rId2" action="ppaction://hlinksldjump"/>"#;
    let click = |id: &str| format!(r#"<a:hlinkClick r:id="{id}"/>"#);
    let linked =
        |link: &str, text: &str| format!("<a:r><a:rPr>{link}</a:rPr><a:t>{text}</a:t></a:r>");
    let paragraph = format!(
        "<a:p>{}{}{}</a:p>",
        linked(jump, "next"),
        linked(&click("rId3"), "site"),
        linked(&click("rId4"), "file")
    );
    let mut pptx = Pptx::default();
    let second = "ppt/slides/slide2.xml";
    pptx.slide_with(
        "",
        &boxed(&xfrm([0, 0, 1, 1]), &words(&paragraph)),
        "",
        &[
            Rel::Part("slide", second),
            Rel::External("hyperlink", "https://example.com/a"),
            Rel::External("hyperlink", "file:///etc/passwd"),
        ],
    );
    pptx.slide("");
    let (read, deck) = read(&pptx.build());

    let Content::Text(body) = &element(slide(&deck, 0), 0).content else {
        panic!("a text box");
    };
    let links: Vec<_> = body[0].runs.iter().map(|run| run.link.clone()).collect();
    let next = slide(&deck, 1).page.id.clone();
    let site = Link::Href("https://example.com/a".to_owned());
    assert_eq!(links, [Some(Link::Page(next)), Some(site), None]);
    assert_eq!(dropped(&read), [("actions", 1)]);
}

#[test]
fn paragraphs_lists_and_levels_are_read() {
    let style = r#"<a:lstStyle><a:lvl1pPr marL="457200" indent="-457200"><a:buChar char="–"/><a:defRPr sz="2000" b="1"/></a:lvl1pPr></a:lstStyle>"#;
    let paragraphs = concat!(
        r#"<a:p><a:pPr lvl="1" algn="ctr"><a:buAutoNum type="alphaLcParenR" startAt="3"/></a:pPr>"#,
        r#"<a:r><a:rPr b="0" i="1" sz="1400"><a:latin typeface="+mj-lt"/></a:rPr><a:t>one</a:t></a:r>"#,
        r#"<a:br/><a:fld id="{1}" type="slidenum"><a:t>9</a:t></a:fld>"#,
        r#"<a:r><a:t>two</a:t></a:r></a:p><a:p/>"#,
    );
    let body = format!(
        "<p:txBody><a:bodyPr anchor=\"ctr\"><a:normAutofit fontScale=\"62500\"/></a:bodyPr>{style}{paragraphs}</p:txBody>"
    );
    let (_, deck) = read(&one_slide(&boxed(&xfrm([0, 0, 1, 1]), &body)));

    let element = element(slide(&deck, 0), 0);
    assert_eq!(element.v_align.value, "middle");
    assert_eq!(element.levels[0].size, Some(2_000));
    assert_eq!(element.levels[0].hanging, Some(457_200));
    // The levels below the first one that is set say nothing of their own.
    assert_eq!(element.levels[1].size, None);
    let Content::Text(body) = &element.content else {
        panic!("a text box");
    };
    let first = &body[0];
    assert_eq!((first.level, first.start), (1, Some(3)));
    assert_eq!(first.layout.align.value, "center");
    assert_eq!(first.layout.numbering.value, "a)");
    let content: Vec<_> = first.runs.iter().map(|run| run.content.clone()).collect();
    assert_eq!(
        content,
        [
            RunContent::Text("one".to_owned()),
            RunContent::Break,
            RunContent::SlideNumber,
            RunContent::Text("two".to_owned()),
        ]
    );
    let style = &first.runs[0].style;
    assert_eq!((style.italic.value, style.size.value), (true, 1_400));
    assert_eq!(style.font.value, "+major");
    assert_eq!(body.len(), 2);
}

#[test]
fn adjust_values_take_the_order_of_the_deck() {
    let guides = |shape_name: &str, guides: &[(&str, i64)]| {
        let guides: String = guides
            .iter()
            .map(|(name, value)| format!(r#"<a:gd name="{name}" fmla="val {value}"/>"#))
            .collect();
        let geometry =
            format!(r#"<a:prstGeom prst="{shape_name}"><a:avLst>{guides}</a:avLst></a:prstGeom>"#);
        shape("", &(xfrm([0, 0, 9, 9]) + &geometry), "")
    };
    let shapes = guides("hexagon", &[("vf", 2), ("adj", 1)])
        + &guides("star5", &[("adj", 3)])
        + &guides("star5", &[("hf", 4)]);
    let (_, deck) = read(&one_slide(&shapes));

    let elements = &slide(&deck, 0).page.elements;
    let values: Vec<_> = elements.iter().map(|e| e.adjust.value.clone()).collect();
    assert_eq!(values, [Some(vec![1, 2]), Some(vec![3]), None]);
}

#[test]
fn nested_groups_keep_every_object_in_its_place() {
    let group = |box_: [i64; 4], turn: &str, inner: [i64; 2], shapes: String| {
        let [x, y, w, h] = box_;
        let [cw, ch] = inner;
        format!(
            r#"<p:grpSp><p:nvGrpSpPr><p:cNvPr id="9" name="g"/></p:nvGrpSpPr><p:grpSpPr><a:xfrm {turn}><a:off x="{x}" y="{y}"/><a:ext cx="{w}" cy="{h}"/><a:chOff x="0" y="0"/><a:chExt cx="{cw}" cy="{ch}"/></a:xfrm></p:grpSpPr>{shapes}</p:grpSp>"#
        )
    };
    let at = |box_| shape("", &xfrm(box_), "");
    let square = [1_000_000, 1_000_000];
    let turned = group(
        [0, 0, 1_000_000, 1_000_000],
        r#"rot="5400000""#,
        square,
        at([0, 0, 1_000_000, 500_000]),
    );
    let shapes = group(
        [1_000_000, 1_000_000, 4_000_000, 2_000_000],
        "",
        [2_000_000, 1_000_000],
        turned + &at([1_000_000, 500_000, 500_000, 250_000]),
    );
    let (_, deck) = read(&one_slide(&(shapes + &at([5, 5, 5, 5]))));

    let elements = &slide(&deck, 0).page.elements;
    let placed: Vec<_> = elements
        .iter()
        .map(|e| (e.frame.value, e.rot.value))
        .collect();
    assert_eq!(
        placed,
        [
            ([1_500_000, 1_500_000, 2_000_000, 1_000_000], 5_400_000),
            ([3_000_000, 2_000_000, 1_000_000, 500_000], 0),
            ([5, 5, 5, 5], 0),
        ]
    );
    assert!(elements[0].group.is_some());
    assert_eq!(elements[0].group, elements[1].group);
    assert_eq!(elements[2].group, None);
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
    assert_eq!(dropped(&read), [("images", 1)]);
}

#[test]
fn each_dropped_feature_is_named_once_with_its_count() {
    let frame = |uri: &str| {
        format!(
            r#"<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="f"/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="1" cy="1"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/{uri}"/></a:graphic></p:graphicFrame>"#
        )
    };
    let place = xfrm([0, 0, 1, 1]);
    let shadow = r#"<a:effectLst><a:outerShdw/></a:effectLst>"#;
    let custom = shape("", &format!("{place}<a:custGeom/>"), "");
    let worded = shape(
        "",
        &format!("{place}<a:custGeom/>"),
        &words(&format!("<a:p>{}</a:p>", run("", "kept"))),
    );
    let columns = r#"<p:txBody><a:bodyPr numCol="2" vert="vert270"/><a:p/></p:txBody>"#;
    let radial = r#"<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="000000"/></a:gs><a:gs pos="100000"><a:srgbClr val="FFFFFF"/></a:gs></a:gsLst><a:path path="circle"/></a:gradFill>"#;
    let shapes = [
        frame("chart"),
        frame("chart"),
        frame("diagram"),
        frame("table"),
        custom,
        worded,
        shape("", &format!("{place}{shadow}"), ""),
        shape("", &format!("{place}{shadow}"), ""),
        shape("", &format!("{place}{radial}"), ""),
        shape("", &format!("{place}<a:pattFill/>"), ""),
        shape("", &place, columns),
        r#"<p:sp><p:nvSpPr><p:cNvPr id="5" name="h" hidden="1"/></p:nvSpPr></p:sp>"#.to_owned(),
        r#"<p:contentPart r:id="rId9"/>"#.to_owned(),
    ]
    .concat();
    let timing = r#"<p:timing><p:tnLst><p:par><p:cTn presetClass="entr"/></p:par><p:par><p:cTn presetClass="exit"/></p:par></p:tnLst></p:timing>"#;
    let mut pptx = Pptx::default();
    let comments = "ppt/comments/comment1.xml";
    pptx.add(comments, part("cmLst", "", "<p:cm/><p:cm/><p:cm/>"));
    pptx.add("ppt/vbaProject.bin", vec![0]);
    pptx.slide_with("", &shapes, timing, &[Rel::Part("comments", comments)]);
    let (read, deck) = read(&pptx.build());

    assert_eq!(
        dropped(&read),
        [
            ("animations", 2),
            ("charts", 2),
            ("comments", 3),
            ("customShapes", 2),
            ("effects", 2),
            ("gradients", 1),
            ("hiddenObjects", 1),
            ("ink", 1),
            ("macros", 1),
            ("patternFills", 1),
            ("smartArt", 1),
            ("tables", 1),
            ("textColumns", 1),
            ("verticalText", 1),
        ]
    );
    // The custom shape with text stays as a text box, so its words are kept.
    assert_eq!(slide(&deck, 0).page.elements.len(), 6);
}

#[test]
fn a_cropped_picture_fill_covers_its_shape() {
    let mut pptx = Pptx::default();
    pptx.add("ppt/media/image1.png", png(8, 8));
    let filled = |rest: &str| {
        let fill = format!(r#"<a:blipFill><a:blip r:embed="rId2"/>{rest}</a:blipFill>"#);
        shape("", &format!("{}{fill}", xfrm([0, 0, 1, 1])), "")
    };
    let shapes = [
        filled(r#"<a:srcRect l="10000" r="10000"/><a:stretch><a:fillRect/></a:stretch>"#),
        filled(r#"<a:stretch><a:fillRect t="-5000" b="-5000"/></a:stretch>"#),
        filled(r#"<a:srcRect l="0"/><a:stretch><a:fillRect l="5000"/></a:stretch>"#),
        filled("<a:stretch><a:fillRect/></a:stretch>"),
    ];
    let rels = [Rel::Part("image", "ppt/media/image1.png")];
    pptx.slide_with("", &shapes.concat(), "", &rels);
    let (_, deck) = read(&pptx.build());

    let elements = slide(&deck, 0).page.elements.iter();
    let modes: Vec<_> = elements
        .map(|element| match &element.fill.value {
            Fill::Image { mode, .. } => *mode,
            other => panic!("a picture fill, not {other:?}"),
        })
        .collect();
    // A fill without a `mode` reads as stretched.
    assert_eq!(modes, ["cover", "cover", "stretch", "stretch"].map(Some));
}

#[test]
fn a_free_form_keeps_words_that_follow_an_empty_run() {
    let body = words(&format!("<a:p>{}{}</a:p>", run("", ""), run("", "later")));
    let geometry = format!("{}<a:custGeom/>", xfrm([0, 0, 1, 1]));
    let (read, deck) = read(&one_slide(&shape("", &geometry, &body)));

    assert_eq!(slide(&deck, 0).page.elements.len(), 1);
    assert_eq!(dropped(&read), [("customShapes", 1)]);
}

#[test]
fn a_group_fill_reaches_its_shapes() {
    let inherits = shape("", &format!("{}<a:grpFill/>", xfrm([0, 0, 1, 1])), "");
    let group = |fill: &str, body: &str| {
        format!("<p:grpSp><p:nvGrpSpPr/><p:grpSpPr>{fill}</p:grpSpPr>{body}</p:grpSp>")
    };
    let paint = r#"<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>"#;
    let nested = group("<a:grpFill/>", &inherits);
    let shapes = group(paint, &nested) + &group("", &inherits);
    let (_, deck) = read(&one_slide(&shapes));

    let elements = &slide(&deck, 0).page.elements;
    assert_eq!(elements[0].fill.value, Fill::Solid(theme("accent1")));
    assert_eq!(elements[1].fill.from, Source::Default);
}

#[test]
fn a_theme_background_that_is_no_colour_is_counted() {
    let mut pptx = Pptx::default();
    let styles = "<a:solidFill/><a:gradFill/><a:blipFill/>";
    pptx.formats = format!("<a:bgFillStyleLst>{styles}</a:bgFillStyleLst>");
    for index in [1001, 1002, 1003, 1003] {
        let colour = r#"<a:schemeClr val="bg2"/>"#;
        pptx.background = format!(r#"<p:bg><p:bgRef idx="{index}">{colour}</p:bgRef></p:bg>"#);
        pptx.slide("");
    }
    let (read, deck) = read(&pptx.build());

    assert_eq!(slide(&deck, 1).page.bg.value, Fill::Solid(theme("bg2")));
    assert_eq!(dropped(&read), [("gradients", 1), ("images", 2)]);
}

#[test]
fn a_slide_without_a_layout_takes_the_first_there_is() {
    let mut pptx = Pptx::default();
    pptx.bare_master = true;
    let widths = r#"<a:lnStyleLst><a:ln w="25400"/></a:lnStyleLst>"#;
    pptx.add_master(200, widths);
    let styled = r#"<p:style><a:lnRef idx="1"><a:schemeClr val="accent3"/></a:lnRef></p:style>"#;
    // The layout this slide names is in no master's list.
    pptx.slide(&shape("", &xfrm([0, 0, 9, 9]), styled));
    let (_, deck) = read(&pptx.build());

    assert_eq!(deck.layouts.len(), 200);
    let slide = slide(&deck, 0);
    assert_eq!(slide.layout, Some(0));
    // The width is that of the theme of the layout's own master.
    let Line::Solid { color, width, .. } = &element(slide, 0).stroke.value else {
        panic!("a line style");
    };
    assert_eq!((color, *width), (&theme("accent3"), 25_400));
}

#[test]
fn a_solid_theme_background_takes_the_colour_of_its_reference() {
    let mut pptx = Pptx::default();
    let styles = concat!(
        r#"<a:solidFill><a:schemeClr val="phClr"><a:tint val="40000"/></a:schemeClr></a:solidFill>"#,
        r#"<a:solidFill><a:srgbClr val="112233"/></a:solidFill>"#,
    );
    pptx.formats = format!("<a:bgFillStyleLst>{styles}</a:bgFillStyleLst>");
    for index in [1001, 1002] {
        let colour = r#"<a:schemeClr val="bg2"><a:lumMod val="90000"/></a:schemeClr>"#;
        pptx.background = format!(r#"<p:bg><p:bgRef idx="{index}">{colour}</p:bgRef></p:bg>"#);
        pptx.slide("");
    }
    let (read, deck) = read(&pptx.build());

    let mut referred = theme("bg2");
    referred.lum_mod = Some(90_000);
    referred.tint = Some(40_000);
    assert_eq!(slide(&deck, 0).page.bg.value, Fill::Solid(referred));
    // A style with a colour of its own takes nothing from the reference.
    let mut own = theme("bg2");
    own.base = ColorBase::Rgb("#112233".to_owned());
    assert_eq!(slide(&deck, 1).page.bg.value, Fill::Solid(own));
    assert!(dropped(&read).is_empty());
}

#[test]
fn a_line_with_words_is_a_text_box() {
    let line = |preset: &str, height| {
        let outline = r#"<a:ln><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>"#;
        let place = xfrm([0, 0, 9, height]);
        format!(r#"{place}<a:prstGeom prst="{preset}"/>{outline}"#)
    };
    let said = words(&format!("<a:p>{}</a:p>", run("", "said")));
    let shapes = [
        shape("", &line("line", 9), &said),
        shape("", &line("straightConnector1", 0), &said),
        shape(r#"<p:ph idx="1"/>"#, &line("bentConnector3", 9), &said),
        shape("", &line("line", 0), &words("<a:p/>")),
    ];
    let (read, deck) = read(&one_slide(&shapes.concat()));

    let elements = &slide(&deck, 0).page.elements;
    for element in &elements[..3] {
        let Content::Text(body) = &element.content else {
            panic!("a text box, not {:?}", element.content);
        };
        assert_eq!(body[0].runs[0].content, RunContent::Text("said".to_owned()));
        assert_eq!(element.stroke.from, Source::Default);
    }
    assert_eq!(elements[1].frame.value, [0, 0, 9, 0]);
    assert_eq!(elements[2].placeholder, Some(("object", 1)));
    assert!(matches!(elements[3].content, Content::Line { .. }));
    assert_eq!(dropped(&read), [("customShapes", 3)]);
}

#[test]
fn text_effects_a_deck_has_no_mark_for_are_counted() {
    let highlighted = r#"<a:r><a:rPr><a:highlight><a:srgbClr val="FFFF00"/></a:highlight></a:rPr><a:t>d</a:t></a:r>"#;
    let paragraph = format!(
        "<a:p>{}{}{}{highlighted}{}</a:p>",
        run(r#"cap="all""#, "a"),
        run(r#"baseline="30000""#, "b"),
        run(r#"baseline="-25000""#, "c"),
        run(r#"cap="none" baseline="0""#, "e"),
    );
    let levels = r#"<a:lstStyle><a:lvl1pPr><a:defRPr cap="small"/></a:lvl1pPr><a:lvl2pPr><a:defRPr baseline="30000"/></a:lvl2pPr></a:lstStyle>"#;
    let body = format!("<p:txBody><a:bodyPr/>{levels}{paragraph}</p:txBody>");
    let (read, _) = read(&one_slide(&boxed(&xfrm([0, 0, 1, 1]), &body)));

    // Four runs, and one for the list of level styles.
    assert_eq!(dropped(&read), [("textEffects", 5)]);
}

#[test]
fn a_link_on_a_line_is_counted() {
    let place = xfrm([0, 0, 9, 9]);
    let linked = format!(
        r#"<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="6" name="c"><a:hlinkClick r:id="rId2"/></p:cNvPr></p:nvCxnSpPr><p:spPr>{place}</p:spPr></p:cxnSp>"#
    );
    let mut pptx = Pptx::default();
    let site = [Rel::External("hyperlink", "https://example.com/")];
    pptx.slide_with("", &linked, "", &site);
    let (read, deck) = read(&pptx.build());

    assert_eq!(element(slide(&deck, 0), 0).link, None);
    assert_eq!(dropped(&read), [("actions", 1)]);
}

#[test]
fn a_line_style_with_a_gradient_takes_one_colour_and_is_counted() {
    let outline = r#"<a:ln><a:gradFill><a:gsLst><a:gs pos="0"><a:schemeClr val="accent1"/></a:gs><a:gs pos="100000"><a:schemeClr val="accent2"/></a:gs></a:gsLst></a:gradFill></a:ln>"#;
    let geometry = format!("{}{outline}", xfrm([0, 0, 9, 9]));
    let (read, deck) = read(&one_slide(&shape("", &geometry, "")));

    let Line::Solid { color, .. } = &element(slide(&deck, 0), 0).stroke.value else {
        panic!("a line style");
    };
    assert_eq!(*color, theme("accent1"));
    assert_eq!(dropped(&read), [("gradients", 1)]);
}

#[test]
fn a_picture_bullet_is_counted() {
    let bullet = r#"<a:buBlip><a:blip r:embed="rId9"/></a:buBlip>"#;
    let levels = format!(
        "<a:lstStyle><a:lvl1pPr>{bullet}</a:lvl1pPr><a:lvl2pPr>{bullet}</a:lvl2pPr></a:lstStyle>"
    );
    let paragraph = format!("<a:p><a:pPr>{bullet}</a:pPr></a:p>");
    let body = format!("<p:txBody><a:bodyPr/>{levels}{paragraph}{paragraph}</p:txBody>");
    let (read, _) = read(&one_slide(&boxed(&xfrm([0, 0, 1, 1]), &body)));

    // Two paragraphs, and one for the list of level styles.
    assert_eq!(dropped(&read), [("images", 3)]);
}

#[test]
fn macros_are_found_however_their_part_is_spelled() {
    let mut pptx = Pptx::default();
    pptx.add("ppt/VBAProject.BIN", vec![0]);
    pptx.slide("");
    let (read, _) = read(&pptx.build());

    assert_eq!(dropped(&read), [("macros", 1)]);
}

#[test]
fn a_gif_and_a_jpeg_give_their_sides() {
    let gif = [&b"GIF89a"[..], &[0x2c, 0x01, 0xc8, 0x00]].concat();
    // An application segment, then the frame header: 8 bits, 30 high, 40 wide.
    let jpeg = [
        0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 30, 0, 40, 1, 1, 0x11, 0,
    ];
    let targets = ["ppt/media/image1.gif", "ppt/media/image2.jpg"];
    let mut pptx = Pptx::default();
    pptx.add(targets[0], gif);
    pptx.add(targets[1], jpeg.to_vec());
    let rels = targets.map(|target| Rel::Part("image", target));
    pptx.slide_with("", &(picture("rId2") + &picture("rId3")), "", &rels);
    let (read, _) = read(&pptx.build());

    let sides: Vec<_> = read.pictures.iter().map(|p| (p.width, p.height)).collect();
    assert_eq!(sides, [(300, 200), (40, 30)]);
}

#[test]
fn a_flipped_group_mirrors_a_turned_object() {
    let group = r#"<a:xfrm flipH="1"><a:off x="1000" y="2000"/><a:ext cx="4000" cy="2000"/><a:chOff x="500" y="500"/><a:chExt cx="2000" cy="500"/></a:xfrm>"#;
    let child =
        r#"<a:xfrm rot="5400000"><a:off x="500" y="500"/><a:ext cx="200" cy="100"/></a:xfrm>"#;
    let shapes = format!(
        "<p:grpSp><p:nvGrpSpPr/><p:grpSpPr>{group}</p:grpSpPr>{}</p:grpSp>",
        shape("", child, "")
    );
    let (_, deck) = read(&one_slide(&shapes));

    let placed = element(slide(&deck, 0), 0);
    assert_eq!(placed.frame.value, [4_400, 2_100, 800, 200]);
    assert_eq!(
        (placed.rot.value, placed.flip.value),
        (16_200_000, Some("h"))
    );
}

#[test]
fn a_slide_keeps_its_colour_map() {
    let rest = r#"<p:clrMapOvr><a:overrideClrMapping bg1="dk1" tx1="lt1"/></p:clrMapOvr>"#;
    let mut pptx = Pptx::default();
    pptx.slide_with("", "", rest, &[]);
    let (_, deck) = read(&pptx.build());

    assert_eq!(
        slide(&deck, 0).page.color_map,
        [("bg1", "dk1"), ("tx1", "lt1")]
    );
}

#[test]
fn a_line_reference_gives_the_width_of_its_style() {
    let styled = r#"<p:style><a:lnRef idx="2"><a:schemeClr val="accent3"/></a:lnRef></p:style>"#;
    let own = format!(r#"{}<a:ln w="100"/>"#, xfrm([0, 0, 9, 9]));
    let shapes = shape("", &xfrm([0, 0, 9, 9]), styled) + &shape("", &own, styled);
    let mut pptx = Pptx::default();
    pptx.formats = r#"<a:lnStyleLst><a:ln w="6350"/><a:ln w="12700"/></a:lnStyleLst>"#.to_owned();
    pptx.slide(&shapes);
    let (_, deck) = read(&pptx.build());

    let widths: Vec<_> = slide(&deck, 0)
        .page
        .elements
        .iter()
        .map(|element| match &element.stroke.value {
            Line::Solid { width, .. } => *width,
            other => panic!("a line style, not {other:?}"),
        })
        .collect();
    assert_eq!(widths, [12_700, 100]);
}
