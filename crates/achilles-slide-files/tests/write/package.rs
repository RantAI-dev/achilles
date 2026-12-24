use std::collections::{BTreeMap, BTreeSet};

use achilles_office::ooxml::relationship::Target;
use achilles_office::{OfficeError, OfficeFormat, extract_safe_entries};
use achilles_slide_codec::deck::{Content, Deck, Layout, Master};
use achilles_slide_files::write_pptx;

use crate::shared;
use crate::support::{CAP, Package, Xml, deck, every_feature, pictures, seed, written};

#[test]
fn a_deck_of_every_element_writes_and_passes_our_own_guard() {
    let bytes = written(&every_feature()).bytes;
    let package = Package::open(&bytes);
    let limits = OfficeFormat::Pptx.limits();
    let entries = extract_safe_entries(&bytes, OfficeFormat::Pptx).unwrap();
    assert!(entries.len() <= limits.max_entries);
    let total: usize = entries.iter().map(|entry| entry.data.len()).sum();
    assert!(total as u64 <= limits.max_decompressed_bytes);
    for name in [
        "/docProps/core.xml",
        "/docProps/app.xml",
        "/ppt/presentation.xml",
        "/ppt/presProps.xml",
        "/ppt/viewProps.xml",
        "/ppt/tableStyles.xml",
        "/ppt/slideMasters/slideMaster1.xml",
        "/ppt/theme/theme1.xml",
        "/ppt/slideLayouts/slideLayout2.xml",
        "/ppt/slides/slide4.xml",
    ] {
        assert!(package.has(name), "{name}");
    }
    assert!(!package.has("/ppt/slides/slide5.xml"), "a deleted slide");
    assert!(
        package
            .text("/docProps/core.xml")
            .contains("Quarterly review")
    );
}

#[test]
fn the_same_deck_gives_the_same_bytes() {
    let first = written(&every_feature()).bytes;
    let second = written(&every_feature()).bytes;
    assert!(first == second);
}

#[test]
fn every_relationship_has_its_part_and_every_part_its_content_type() {
    let package = Package::of(&every_feature());
    let mut reached = BTreeSet::new();
    let mut sources: Vec<Option<String>> = package.parts().into_iter().map(Some).collect();
    sources.push(None);
    for source in &sources {
        let links = package.links(source.as_deref());
        for (_, _, target) in &links {
            if let Target::Part(name) = target {
                assert!(package.reader.contains(name), "{source:?} -> {name:?}");
                reached.insert(name.as_str().to_owned());
            }
        }
        let Some(source) = source.as_deref().filter(|name| name.ends_with(".xml")) else {
            continue;
        };
        package.xml(source).walk(&mut |xml| {
            for (key, id) in &xml.attributes {
                let named = key.starts_with("r:") && !id.is_empty();
                assert!(
                    !named || links.iter().any(|link| link.0 == *id),
                    "{source}: {key} {id}"
                );
            }
        });
    }
    for name in package.reader.part_names() {
        if name.extension() == Some("rels") {
            continue;
        }
        assert!(package.reader.content_type(name).is_some(), "{name:?}");
        assert!(reached.contains(name.as_str()), "nothing leads to {name:?}");
    }
}

#[test]
fn ids_are_unique_and_above_their_floor() {
    let mut two_masters = every_feature();
    let mut second: Master = two_masters.masters[0].clone();
    second.page.id = "m2".to_owned();
    let mut layout: Layout = two_masters.layouts[0].clone();
    layout.page.id = "l3".to_owned();
    layout.master = Some(1);
    two_masters.masters.push(second);
    two_masters.layouts.push(layout);
    let package = Package::of(&two_masters);

    let presentation = package.xml("/ppt/presentation.xml");
    let number = |xml: &Xml| xml.attr("id").unwrap().parse::<u64>().unwrap();
    let slides: Vec<u64> = presentation
        .all("p:sldId")
        .into_iter()
        .map(number)
        .collect();
    assert_eq!(slides, [256, 257, 258, 259]);
    let mut high: Vec<u64> = presentation
        .all("p:sldMasterId")
        .into_iter()
        .map(number)
        .collect();
    assert_eq!(high.len(), 2);
    for name in package.parts() {
        if name.starts_with("/ppt/slideMasters/") {
            let layouts = package.xml(&name);
            high.extend(layouts.all("p:sldLayoutId").into_iter().map(number));
        }
        if !name.ends_with(".xml") {
            continue;
        }
        let xml = package.xml(&name);
        let ids: Vec<u64> = xml.all("p:cNvPr").into_iter().map(number).collect();
        let unique: BTreeSet<u64> = ids.iter().copied().collect();
        assert_eq!(unique.len(), ids.len(), "{name}");
        if let Some(root) = xml.path(&["p:cSld", "p:spTree", "p:nvGrpSpPr", "p:cNvPr"]) {
            assert_eq!(root.attr("id"), Some("1"), "{name}");
        }
    }
    let unique: BTreeSet<u64> = high.iter().copied().collect();
    assert_eq!(unique.len(), high.len());
    assert!(high.iter().all(|id| *id >= 2_147_483_648));
}

const FILL: &str = "a:noFill a:solidFill a:gradFill a:blipFill";

/// The children each element may have, in the order of the schema. Names that stand in one word
/// group may come in any order among themselves.
fn order(parent: &str) -> Option<Vec<&'static str>> {
    let shapes = "p:sp p:cxnSp p:pic p:graphicFrame p:grpSp";
    Some(match parent {
        "p:presentation" => vec![
            "p:sldMasterIdLst",
            "p:notesMasterIdLst",
            "p:sldIdLst",
            "p:sldSz",
            "p:notesSz",
            "p:defaultTextStyle",
        ],
        "p:sld" => vec!["p:cSld", "p:clrMapOvr", "p:transition"],
        "p:sldLayout" | "p:notes" => vec!["p:cSld", "p:clrMapOvr"],
        "p:sldMaster" => vec!["p:cSld", "p:clrMap", "p:sldLayoutIdLst", "p:txStyles"],
        "p:notesMaster" => vec!["p:cSld", "p:clrMap", "p:notesStyle"],
        "p:txStyles" => vec!["p:titleStyle", "p:bodyStyle", "p:otherStyle"],
        "p:cSld" => vec!["p:bg", "p:spTree"],
        "p:bgPr" => vec![FILL, "a:effectLst"],
        "p:spTree" | "p:grpSp" => vec!["p:nvGrpSpPr", "p:grpSpPr", shapes],
        "p:sp" => vec!["p:nvSpPr", "p:spPr", "p:txBody"],
        "p:pic" => vec!["p:nvPicPr", "p:blipFill", "p:spPr"],
        "p:cxnSp" => vec!["p:nvCxnSpPr", "p:spPr"],
        "p:graphicFrame" => vec!["p:nvGraphicFramePr", "p:xfrm", "a:graphic"],
        "p:spPr" => vec!["a:xfrm", "a:prstGeom", FILL, "a:ln"],
        "p:blipFill" | "a:blipFill" => vec!["a:blip", "a:srcRect", "a:tile a:stretch"],
        "a:ln" | "a:lnL" | "a:lnR" | "a:lnT" | "a:lnB" => {
            vec![FILL, "a:prstDash", "a:headEnd", "a:tailEnd"]
        }
        "p:txBody" | "a:txBody" => vec!["a:bodyPr", "a:lstStyle", "a:p"],
        "a:bodyPr" => vec!["a:noAutofit a:normAutofit a:spAutoFit"],
        "a:p" => vec!["a:pPr", "a:r a:br a:fld", "a:endParaRPr"],
        name if name == "a:pPr" || name.starts_with("a:lvl") => vec![
            "a:lnSpc",
            "a:spcBef",
            "a:spcAft",
            "a:buNone a:buAutoNum a:buChar",
            "a:defRPr",
        ],
        "a:rPr" | "a:defRPr" => vec!["a:ln", FILL, "a:latin", "a:hlinkClick"],
        "a:tbl" => vec!["a:tblPr", "a:tblGrid", "a:tr"],
        "a:tblPr" => vec![FILL, "a:tableStyleId"],
        "a:tc" => vec!["a:txBody", "a:tcPr"],
        "a:tcPr" => vec!["a:lnL", "a:lnR", "a:lnT", "a:lnB", FILL],
        _ => return None,
    })
}

#[test]
fn children_stand_in_schema_order() {
    let package = Package::of(&every_feature());
    let mut seen = BTreeSet::new();
    for name in package.parts() {
        if !name.ends_with(".xml") {
            continue;
        }
        package.xml(&name).walk(&mut |xml| {
            let Some(order) = order(&xml.name) else {
                return;
            };
            seen.insert(xml.name.clone());
            let mut last = 0;
            for child in &xml.children {
                let rank = order
                    .iter()
                    .position(|group| group.split(' ').any(|word| word == child.name));
                let rank = rank.unwrap_or_else(|| panic!("{name}: {} in {}", child.name, xml.name));
                assert!(rank >= last, "{name}: {} late in {}", child.name, xml.name);
                last = rank;
            }
        });
    }
    for wanted in [
        "p:sld",
        "p:sp",
        "a:tcPr",
        "a:rPr",
        "a:pPr",
        "a:blipFill",
        "a:lnB",
    ] {
        assert!(seen.contains(wanted), "{wanted} was not checked");
    }
}

#[test]
fn a_file_over_the_cap_is_refused() {
    let found = write_pptx(&every_feature(), "Quarterly review", pictures(), 4_096);
    assert!(matches!(found, Err(OfficeError::PayloadTooLarge)));
}

#[test]
fn the_seed_writes() {
    let package = Package::of(&seed());
    assert!(package.has("/ppt/slides/slide1.xml"));
    assert!(package.has("/ppt/slideLayouts/slideLayout6.xml"));
    assert!(!package.has("/ppt/notesMasters/notesMaster1.xml"));
}

#[test]
fn a_master_without_colours_or_fonts_takes_those_of_the_seed() {
    let mut bare = seed();
    bare.masters[0].colors = None;
    bare.masters[0].fonts = None;
    let theme = |deck: &Deck| Package::of(deck).text("/ppt/theme/theme1.xml");
    assert_eq!(theme(&bare), theme(&seed()));
}

#[test]
fn a_deck_without_a_master_or_a_layout_still_has_both() {
    let parts = serde_json::json!({"pages": {
        "s": {"type": "slide", "pos": "V", "elements": {}},
    }});
    let package = Package::of(&deck(&parts));
    assert!(package.has("/ppt/slideMasters/slideMaster1.xml"));
    assert!(package.has("/ppt/slideLayouts/slideLayout1.xml"));
    let links = package.links(Some("/ppt/slides/slide1.xml"));
    assert_eq!(links[0].1, "slideLayout");
}

/// What the rules of a deck allow at most: 500 slides with notes, 200 layouts on one of 20
/// masters and 2,000 pictures.
#[test]
fn the_largest_deck_the_limits_allow_passes_the_guard() {
    let full = every_feature();
    let elements = &full.slides[1].page.elements;
    let wide = elements.iter().find(|element| {
        matches!(&element.content, Content::Image(picture) if picture.image.as_deref() == Some("wide"))
    });
    let mut picture = wide.unwrap().clone();
    picture.group = None;
    picture.link = None;
    let entry = full.images["wide"].clone();
    let file = pictures()["wide"].clone();

    let mut large = seed();
    let slide = large.slides[0].clone();
    let mut files = BTreeMap::new();
    large.slides = (0..500)
        .map(|number| {
            let mut slide = slide.clone();
            slide.page.id = format!("s{number}");
            slide.notes = full.slides[0].notes.clone();
            for at in 0..4 {
                let id = format!("p{number}-{at}");
                large.images.insert(id.clone(), entry.clone());
                files.insert(id.clone(), file.clone());
                let mut picture = picture.clone();
                picture.id = id.clone();
                if let Content::Image(shown) = &mut picture.content {
                    shown.image = Some(id);
                }
                slide.page.elements.push(picture);
            }
            slide
        })
        .collect();
    let master = large.masters[0].clone();
    large.masters = vec![master; 20];
    let mut layout = large.layouts[0].clone();
    layout.master = Some(0);
    large.layouts = vec![layout; 200];

    let written = write_pptx(&large, "Quarterly review", files, CAP).unwrap();
    assert!(written.dropped.is_empty());
    let package = Package::open(&written.bytes);
    assert!(package.has("/ppt/slides/slide500.xml"));
    assert!(package.has("/ppt/notesSlides/notesSlide500.xml"));
    assert!(package.has("/ppt/media/image2000.png"));
    let entries = extract_safe_entries(&written.bytes, OfficeFormat::Pptx).unwrap();
    assert_eq!(entries.len(), 4_510);
}

#[test]
fn every_shared_case_writes_and_passes_the_guard() {
    for case in shared::cases("slide-doc-cases.json") {
        let name = case["name"].as_str().unwrap();
        let found = write_pptx(&deck(&case["parts"]), name, pictures(), CAP);
        let written = found.unwrap_or_else(|error| panic!("{name}: {error}"));
        Package::open(&written.bytes);
    }
}

/// Writes the file the owner opens in PowerPoint:
/// `ACHILLES_PPTX_SAMPLE=<path> cargo test -p achilles-slide-files --test write -- --ignored`.
#[test]
#[ignore = "writes a file to the path in ACHILLES_PPTX_SAMPLE"]
fn write_the_sample_file() {
    let path = std::env::var("ACHILLES_PPTX_SAMPLE").expect("ACHILLES_PPTX_SAMPLE");
    std::fs::write(path, written(&every_feature()).bytes).unwrap();
}
