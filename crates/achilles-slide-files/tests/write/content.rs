use achilles_slide_files::write_pptx;

use achilles_office::Dropped;
use achilles_office::ooxml::relationship::Target;
use achilles_slide_codec::deck::Deck;

use crate::support::{CAP, Package, Xml, deck, every_feature, pictures, seed, written};

const SLIDE_1: &str = "/ppt/slides/slide1.xml";
const SLIDE_2: &str = "/ppt/slides/slide2.xml";
const SLIDE_3: &str = "/ppt/slides/slide3.xml";
const SLIDE_4: &str = "/ppt/slides/slide4.xml";

/// The target of the relationship `id` of a part.
fn target(package: &Package, source: &str, id: &str) -> Target {
    let links = package.links(Some(source));
    let found = links.into_iter().find(|link| link.0 == id);
    found.unwrap_or_else(|| panic!("{source}: no {id}")).2
}

fn part(name: &str) -> Target {
    Target::Part(achilles_office::ooxml::part_name::PartName::new(name).unwrap())
}

fn attributes<'a>(xml: &'a Xml, names: &[&str]) -> Vec<Option<&'a str>> {
    names.iter().map(|name| xml.attr(name)).collect()
}

#[test]
fn text_with_control_characters_stays_valid_xml() {
    let text = "a\u{1}b\u{b}c\td\ne\r\nf<&>\"";
    let parts = serde_json::json!({"pages": {"s": {"type": "slide", "pos": "V", "elements": {
        "t": {"kind": "text", "pos": "V", "alt": "one\ntwo", "frame": [0, 0, 100, 100], "body": [
            {"name": "paragraph", "attrs": {}, "content": [{"text": text, "marks": {}}]},
        ]},
    }}}});
    let written = write_pptx(&deck(&parts), "T\u{0}itle", pictures(), CAP).unwrap();
    let package = Package::open(&written.bytes);
    let slide = package.xml(SLIDE_1);
    let body = slide.object("TextBox 1").all("a:p")[0].children.iter();
    let shown: Vec<String> = body
        .map(|run| match run.name.as_str() {
            "a:br" => "|".to_owned(),
            _ => run.words(),
        })
        .collect();
    assert_eq!(shown, ["abc\td", "|", "e", "|", "f<&>\""]);
    assert_eq!(slide.all("p:cNvPr")[1].attr("descr"), Some("one\ntwo"));
    assert!(package.text("/docProps/core.xml").contains("Title"));
}

#[test]
fn an_empty_body_has_one_paragraph() {
    let package = Package::of(&every_feature());
    let mut bodies = 0;
    for name in package.parts() {
        if !name.ends_with(".xml") {
            continue;
        }
        let xml = package.xml(&name);
        for body in xml.all("p:txBody").into_iter().chain(xml.all("a:txBody")) {
            bodies += 1;
            assert!(body.child("a:p").is_some(), "{name}");
        }
    }
    assert!(bodies > 20);
    let slide = package.xml(SLIDE_2);
    assert_eq!(slide.object("Shape 4").all("a:p").len(), 1);
}

#[test]
fn a_merged_table_has_every_cell() {
    let package = Package::of(&every_feature());
    let slide = package.xml(SLIDE_3);
    let table = slide.object("Plan table");
    assert_eq!(table.all("a:tblPr")[0].attr("firstRow"), Some("1"));
    // "No Style, No Grid": without an id each program may pick a style of its own.
    let style = table.all("a:tblPr")[0].child("a:tableStyleId");
    assert_eq!(
        style.map(|style| style.text.as_str()),
        Some("{2D5ABB26-0587-4C30-8999-92F81FD0307C}")
    );
    assert_eq!(table.all("a:gridCol").len(), 3);
    let rows = table.all("a:tr");
    assert_eq!(rows.len(), 3);
    for row in &rows {
        assert_eq!(row.attr("h"), Some("600000"));
        let cells = row.all("a:tc");
        assert_eq!(cells.len(), 3);
        for cell in cells {
            assert!(cell.path(&["a:txBody", "a:p"]).is_some());
            assert!(cell.child("a:tcPr").is_some());
        }
    }
    let span = |row: usize, col: usize| {
        attributes(
            rows[row].all("a:tc")[col],
            &["gridSpan", "rowSpan", "hMerge", "vMerge"],
        )
    };
    assert_eq!(span(1, 0), [Some("2"), Some("2"), None, None]);
    assert_eq!(span(1, 1), [None, Some("2"), Some("1"), None]);
    assert_eq!(span(2, 0), [Some("2"), None, None, Some("1")]);
    assert_eq!(span(2, 1), [None, None, Some("1"), Some("1")]);
    assert_eq!(span(1, 2), [None, None, None, None]);
    assert_eq!(rows[1].all("a:tc")[1].words(), "kept under the merge");
    let origin = rows[1].all("a:tc")[0].child("a:tcPr").unwrap();
    assert_eq!(
        attributes(origin, &["marL", "marT", "marR", "marB", "anchor"]),
        [
            Some("182880"),
            Some("91440"),
            Some("182880"),
            Some("91440"),
            None
        ]
    );
    assert!(origin.path(&["a:lnT", "a:noFill"]).is_some());
    assert!(origin.child("a:lnL").is_some());
    assert!(origin.child("a:lnR").is_none());
}

#[test]
fn inherited_values_are_not_written() {
    let package = Package::of(&every_feature());
    let slide = package.xml(SLIDE_1);
    assert!(slide.path(&["p:cSld", "p:bg"]).is_none());
    assert!(slide.path(&["p:clrMapOvr", "a:masterClrMapping"]).is_some());

    let title = slide.object("Placeholder 1");
    let place = title.all("p:ph")[0];
    assert_eq!(attributes(place, &["type", "idx"]), [Some("title"), None]);
    for absent in ["a:xfrm", "a:prstGeom", "a:solidFill", "a:latin", "a:pPr"] {
        assert!(title.all(absent).is_empty(), "{absent}");
    }
    assert!(title.all("a:bodyPr")[0].attributes.is_empty());
    assert!(title.all("a:rPr").is_empty());

    let body = slide.object("Placeholder 2");
    let first = body.all("a:p")[0];
    assert!(first.child("a:pPr").is_none(), "the bullet is the master's");
    assert_eq!(
        body.all("a:normAutofit")[0].attr("fontScale"),
        Some("92500")
    );
    let runs = first.all("a:rPr");
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].attr("b"), Some("1"));
    assert_eq!(runs[0].attr("sz"), None);

    // The page that set them writes them.
    let master = package.xml("/ppt/slideMasters/slideMaster1.xml");
    assert!(master.path(&["p:cSld", "p:bg", "p:bgPr"]).is_some());
    let title = master.object("Placeholder 1");
    assert!(title.all("a:xfrm").len() == 1);
    assert_eq!(title.all("a:bodyPr")[0].attr("anchor"), Some("ctr"));
    let layout = package.xml("/ppt/slideLayouts/slideLayout1.xml");
    assert!(layout.all("a:xfrm").is_empty());
}

#[test]
fn a_link_to_a_deleted_slide_is_left_out() {
    let written = written(&every_feature());
    assert!(written.dropped.iter().all(|d| d.feature != "links"));
    let package = Package::open(&written.bytes);
    let body = package.xml(SLIDE_1);
    let run = |words: &str| {
        let runs = body.all("a:r");
        let found = runs.into_iter().find(|run| run.words() == words);
        found.unwrap().all("a:hlinkClick").len()
    };
    assert_eq!(run("not the old one"), 0);
    assert_eq!(run("plan on slide 3"), 1);
    let slide = package.xml(SLIDE_3);
    assert!(slide.object("Shape 4").all("a:hlinkClick").is_empty());
}

#[test]
fn a_link_goes_to_its_address_or_its_slide() {
    let package = Package::of(&every_feature());
    let slide = package.xml(SLIDE_1);
    let clicks = slide.all("a:hlinkClick");
    let outside = target(&package, SLIDE_1, clicks[0].attr("r:id").unwrap());
    let address = "https://example.com/pricing%20notes?q=a&b=%3C1%3E";
    assert_eq!(outside, Target::External(address.to_owned()));
    assert_eq!(clicks[0].attr("action"), None);
    assert_eq!(clicks[1].attr("action"), Some("ppaction://hlinksldjump"));
    let jump = target(&package, SLIDE_1, clicks[1].attr("r:id").unwrap());
    assert_eq!(jump, part(SLIDE_3));
    let badge = package.xml(SLIDE_2);
    assert_eq!(badge.object("Team badge").all("a:hlinkClick").len(), 1);
}

#[test]
fn a_picture_without_a_file_is_left_out_and_listed_once() {
    let mut files = pictures();
    let found = write_pptx(&every_feature(), "Deck", files.clone(), CAP).unwrap();
    assert!(found.dropped.contains(&Dropped::new("images", 2)));
    let slide = Package::open(&found.bytes).xml(SLIDE_2);
    assert_eq!(slide.all("p:pic").len(), 2);

    // An element, two fills of shapes and one of a cell name the square.
    files.remove("square");
    let found = write_pptx(&every_feature(), "Deck", files, CAP).unwrap();
    let images: Vec<&Dropped> = found
        .dropped
        .iter()
        .filter(|d| d.feature == "images")
        .collect();
    assert_eq!(images, [&Dropped::new("images", 5)]);
    let package = Package::open(&found.bytes);
    assert!(!package.parts().iter().any(|name| name.ends_with(".gif")));
}

#[test]
fn pictures_are_cropped_tiled_and_made_to_cover() {
    let package = Package::of(&every_feature());
    let slide = package.xml(SLIDE_2);
    let sides = |xml: &Xml| {
        let source = xml.all("a:srcRect")[0];
        attributes(source, &["l", "t", "r", "b"])
            .into_iter()
            .map(|side| side.map(str::to_owned))
            .collect::<Vec<_>>()
    };
    let crop = slide.object("Picture 7");
    let side = |text: &str| Some(text.to_owned());
    assert_eq!(sides(crop), [side("25000"), None, side("10000"), None]);
    assert_eq!(crop.all("a:alphaModFix")[0].attr("amt"), Some("80000"));
    assert_eq!(
        crop.all("p:cNvPr")[0].attr("descr"),
        Some("Weekly sign-ups, cropped to the last month")
    );
    // A picture of 3 by 4 in a box of 2 by 1 keeps 37.5% of its height.
    let cover = slide.object("Shape 9");
    assert_eq!(sides(cover), [None, side("31250"), None, side("31250")]);
    assert!(slide.object("Shape 10").all("a:tile").len() == 1);
    // One picture is one part, however often it is drawn.
    let media: Vec<String> = package.parts();
    let media = media.iter().filter(|name| name.starts_with("/ppt/media/"));
    assert_eq!(media.count(), 3);
    // A background of the slide's own shape needs no cut.
    let last = package.xml(SLIDE_4);
    let bg = last
        .path(&["p:cSld", "p:bg", "p:bgPr", "a:blipFill"])
        .unwrap();
    assert!(bg.child("a:srcRect").is_none());
    assert_eq!(bg.all("a:alphaModFix")[0].attr("amt"), Some("30000"));
}

#[test]
fn shapes_and_lines_keep_their_adjust_values_turns_and_ends() {
    let package = Package::of(&every_feature());
    let slide = package.xml(SLIDE_2);
    let guides = |name: &str| {
        let guides = slide.object(name).all("a:gd");
        let read = guides
            .iter()
            .map(|gd| format!("{} {}", gd.attr("name").unwrap(), gd.attr("fmla").unwrap()));
        read.collect::<Vec<_>>()
    };
    let geom = |name: &str| slide.object(name).all("a:prstGeom")[0].attr("prst");
    assert_eq!(guides("Shape 3"), ["adj val 30000"]);
    assert_eq!(guides("Shape 4"), ["adj val 25000", "vf val 115470"]);
    assert_eq!(guides("Shape 10"), ["adj1 val -20833", "adj2 val 62500"]);
    assert_eq!(geom("Connector 5"), Some("line"));
    assert_eq!(geom("Connector 6"), Some("bentConnector3"));
    assert_eq!(guides("Connector 6"), ["adj1 val 40000"]);
    assert_eq!(geom("Shape 11"), Some("rect"), "a name no reader draws");
    let turned = slide.object("Shape 4").all("a:xfrm")[0];
    assert_eq!(
        attributes(turned, &["rot", "flipH", "flipV"]),
        [Some("900000"), Some("1"), None]
    );
    let line = slide.object("Connector 5");
    assert_eq!(line.all("a:headEnd")[0].attr("type"), Some("oval"));
    assert_eq!(line.all("a:tailEnd")[0].attr("type"), Some("triangle"));
}

#[test]
fn a_group_stays_one_only_when_its_objects_stand_together() {
    let written = written(&every_feature());
    assert!(written.dropped.contains(&Dropped::new("grouping", 1)));
    let slide = Package::open(&written.bytes).xml(SLIDE_2);
    let groups = slide.all("p:grpSp");
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].all("p:sp").len(), 2);
    let transform = groups[0].path(&["p:grpSpPr", "a:xfrm"]).unwrap();
    let box_of = |offset: &str, extent: &str| {
        let offset = transform.child(offset).unwrap();
        let extent = transform.child(extent).unwrap();
        [
            offset.attr("x"),
            offset.attr("y"),
            extent.attr("cx"),
            extent.attr("cy"),
        ]
    };
    let union = [
        Some("838200"),
        Some("1900000"),
        Some("4361800"),
        Some("1100000"),
    ];
    assert_eq!(box_of("a:off", "a:ext"), union);
    assert_eq!(box_of("a:chOff", "a:chExt"), union);
}

#[test]
fn slides_say_how_they_come_and_whether_they_show() {
    let package = Package::of(&every_feature());
    let first = package.xml(SLIDE_1);
    assert_eq!(first.attr("show"), None);
    let transition = first.child("p:transition").unwrap();
    assert_eq!(transition.attr("p14:dur"), Some("700"));
    assert_eq!(transition.attr("spd"), Some("med"));
    assert!(transition.child("p:fade").is_some());
    let old_readers = package.text(SLIDE_1);
    assert!(old_readers.contains("<mc:Fallback><p:transition spd=\"med\"><p:fade/>"));
    let speeds = [SLIDE_2, SLIDE_3].map(|name| {
        let slide = package.xml(name);
        slide
            .child("p:transition")
            .unwrap()
            .attr("spd")
            .unwrap()
            .to_owned()
    });
    assert_eq!(speeds, ["fast", "slow"]);
    let last = package.xml(SLIDE_4);
    assert_eq!(last.attr("show"), Some("0"));
    assert_eq!(last.attr("showMasterSp"), Some("0"));
    assert!(last.child("p:transition").is_none());
    let dark = package.xml("/ppt/slideLayouts/slideLayout2.xml");
    assert_eq!(dark.attr("showMasterSp"), Some("0"));
    let map = dark.path(&["p:clrMapOvr", "a:overrideClrMapping"]).unwrap();
    assert_eq!(map.attributes.len(), 12);
    assert_eq!(map.attr("bg1"), Some("dk2"));
    // The slide's own map, with what its layout and master say for the other names.
    let own = last.path(&["p:clrMapOvr", "a:overrideClrMapping"]).unwrap();
    assert_eq!(
        attributes(own, &["accent1", "accent6", "tx1"]),
        [Some("accent4"), Some("accent5"), Some("lt1")]
    );
}

#[test]
fn notes_have_a_notes_master() {
    let package = Package::of(&every_feature());
    assert!(package.has("/ppt/notesMasters/notesMaster1.xml"));
    assert!(package.has("/ppt/theme/theme2.xml"));
    let presentation = package.xml("/ppt/presentation.xml");
    assert_eq!(presentation.all("p:notesMasterId").len(), 1);
    let notes: Vec<String> = package
        .parts()
        .into_iter()
        .filter(|name| name.starts_with("/ppt/notesSlides/"))
        .collect();
    assert_eq!(notes.len(), 2, "only the slides that have notes");
    let kinds = |source: &str| {
        let mut kinds: Vec<String> = package
            .links(Some(source))
            .into_iter()
            .map(|l| l.1)
            .collect();
        kinds.sort();
        kinds
    };
    assert_eq!(kinds(&notes[0]), ["hyperlink", "notesMaster", "slide"]);
    assert!(kinds(SLIDE_1).contains(&"notesSlide".to_owned()));
    let first = package.xml(&notes[0]);
    assert!(first.words().starts_with("Open with the renewal numbers"));
    assert_eq!(first.all("p:ph")[1].attr("type"), Some("body"));
    let without = Package::of(&seed());
    assert!(!without.has("/ppt/notesMasters/notesMaster1.xml"));
    assert!(
        without
            .xml("/ppt/presentation.xml")
            .all("p:notesMasterId")
            .is_empty()
    );
}

#[test]
fn a_slide_number_is_a_field_with_the_place_of_its_slide() {
    let package = Package::of(&every_feature());
    let field = |name: &str| {
        let xml = package.xml(name);
        let field = xml.all("a:fld")[0];
        (field.attr("type").map(str::to_owned), field.words())
    };
    let kind = Some("slidenum".to_owned());
    assert_eq!(field(SLIDE_1), (kind.clone(), "1".to_owned()));
    assert_eq!(
        field("/ppt/slideMasters/slideMaster1.xml"),
        (kind.clone(), "‹#›".to_owned())
    );
    assert_eq!(
        field("/ppt/notesSlides/notesSlide4.xml"),
        (kind, "4".to_owned())
    );
}

#[test]
fn a_value_that_names_a_theme_colour_keeps_the_name_and_its_changes() {
    let package = Package::of(&every_feature());
    let master = package.xml("/ppt/slideMasters/slideMaster1.xml");
    let bar = master.object("Accent bar").all("a:schemeClr")[0];
    assert_eq!(bar.attr("val"), Some("accent1"));
    assert_eq!(bar.child("a:lumMod").unwrap().attr("val"), Some("75000"));
    let slide = package.xml(SLIDE_2);
    let changes: Vec<&str> = slide.object("Shape 4").all("a:schemeClr")[0]
        .children
        .iter()
        .map(|change| change.name.as_str())
        .collect();
    assert_eq!(changes, ["a:lumMod", "a:lumOff"]);
    let theme = package.text("/ppt/theme/theme1.xml");
    assert!(theme.contains("<a:dk1><a:srgbClr val=\"111827\"/></a:dk1>"));
    assert!(theme.contains("<a:latin typeface=\"Georgia\"/>"));
    let styles = master.path(&["p:txStyles", "p:titleStyle"]).unwrap();
    assert_eq!(
        styles.children.len(),
        9,
        "a level takes the last one before it"
    );
    assert_eq!(styles.all("a:latin")[0].attr("typeface"), Some("+mj-lt"));
}

/// One slide with a box for each address.
fn linked(addresses: &[&str]) -> Deck {
    let elements: serde_json::Map<_, _> = ('a'..)
        .zip(addresses)
        .map(|(id, address)| {
            let shape = serde_json::json!({"kind": "shape", "pos": id, "geom": "rect",
                "frame": [0, 0, 100, 100], "link": {"href": address}, "body": []});
            (id.to_string(), shape)
        })
        .collect();
    deck(&serde_json::json!({"pages": {
        "s": {"type": "slide", "pos": "V", "elements": elements},
    }}))
}

#[test]
fn an_address_is_written_as_a_uri() {
    let cases = [
        (
            "https://example.com/50%/a b%20c",
            "https://example.com/50%25/a%20b%20c",
        ),
        ("https://example.com/a#b#c", "https://example.com/a#b%23c"),
        ("https://[::1]/x[1]", "https://[::1]/x%5B1%5D"),
        (r"https://example.com\a?b=\", "https://example.com/a?b=%5C"),
        ("https://example.com/é", "https://example.com/%C3%A9"),
    ];
    let package = Package::of(&linked(&cases.map(|case| case.0)));
    let links = package.links(Some(SLIDE_1));
    let outside = links.into_iter().filter(|link| link.1 == "hyperlink");
    let written: Vec<Target> = outside.map(|link| link.2).collect();
    let wanted = cases.map(|case| Target::External(case.1.to_owned()));
    assert_eq!(written, wanted);
}

#[test]
fn a_link_inside_the_app_is_left_out() {
    let written = written(&linked(&["/docs/plan", "#top", "/ppt/slides/slide1.xml"]));
    assert!(written.dropped.is_empty());
    let package = Package::open(&written.bytes);
    assert!(package.xml(SLIDE_1).all("a:hlinkClick").is_empty());
    assert_eq!(package.links(Some(SLIDE_1)).len(), 1);
}

#[test]
fn a_slide_without_a_colour_map_keeps_the_one_of_its_layout() {
    let parts = serde_json::json!({"pages": {
        "m": {"type": "master", "pos": "V", "elements": {}},
        "l": {"type": "layout", "pos": "V", "parent": "m", "colorMap": {"bg1": "dk2"},
            "elements": {}},
        "s": {"type": "slide", "pos": "V", "parent": "l", "elements": {}},
    }});
    let slide = Package::of(&deck(&parts)).xml(SLIDE_1);
    let map = slide.path(&["p:clrMapOvr", "a:overrideClrMapping"]);
    let map = map.expect("the map of the layout");
    assert_eq!(map.attributes.len(), 12);
    assert_eq!(map.attr("bg1"), Some("dk2"));
    assert_eq!(map.attr("tx1"), Some("dk1"));
}

#[test]
fn a_group_with_a_table_is_taken_apart() {
    let element = |kind: &str, position: &str, group: &str| {
        serde_json::json!({"kind": kind, "pos": position, "group": group, "name": position,
            "frame": [0, 0, 100, 100]})
    };
    let mut table = element("table", "A", "t");
    table["cols"] = serde_json::json!({"c1": {"pos": "A", "size": 100}});
    table["rows"] = serde_json::json!({"r1": {"pos": "A", "size": 100}});
    let mut beside = element("shape", "B", "t");
    beside["geom"] = "rect".into();
    let mut picture = element("image", "D", "g");
    picture["image"] = "wide".into();
    let parts = serde_json::json!({
        "images": {"wide": ["/v1/blobs/00000000-0000-0000-0000-000000000001", 160, 90]},
        "pages": {"s": {"type": "slide", "pos": "V", "elements": {
            "a": table, "b": beside, "c": element("line", "C", "g"), "d": picture,
        }}},
    });
    let written = written(&deck(&parts));
    assert_eq!(written.dropped, [Dropped::new("grouping", 1)]);
    let slide = Package::open(&written.bytes).xml(SLIDE_1);
    let tree = slide.path(&["p:cSld", "p:spTree"]).unwrap();
    let kinds: Vec<&str> = tree.children.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        kinds[2..],
        ["p:graphicFrame", "p:sp", "p:grpSp"],
        "the table and its neighbour stand alone"
    );
    let group = slide.all("p:grpSp")[0];
    assert!(group.child("p:cxnSp").is_some() && group.child("p:pic").is_some());
}

#[test]
fn the_presentation_lists_the_slides_in_their_order() {
    const PRESENTATION: &str = "/ppt/presentation.xml";
    let package = Package::of(&every_feature());
    let presentation = package.xml(PRESENTATION);
    let listed: Vec<Target> = presentation
        .all("p:sldId")
        .into_iter()
        .map(|slide| target(&package, PRESENTATION, slide.attr("r:id").unwrap()))
        .collect();
    assert_eq!(listed, [SLIDE_1, SLIDE_2, SLIDE_3, SLIDE_4].map(part));
}
