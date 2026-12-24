//! The read document in the server's live handler.
#![allow(clippy::unwrap_used, clippy::panic, reason = "tests")]

mod read_support;

use achilles_crdt::{ChangeRecorder, CrdtAssetHandler, WireUpdate};
use achilles_slide_codec::deck::Content;
use achilles_slide_codec::limits::{MAX_BLOCKS, MAX_DOCUMENT_BYTES};
use achilles_slides::{SlidesHandler, is_poisoned};
use read_support::*;
use std::collections::BTreeMap;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, ClientID, Doc, Map, MapRef, OffsetKind, Options, Out, ReadTxn, StateVector, Transact,
    Update,
};

fn update_of(doc: &Doc, since: &StateVector) -> Vec<u8> {
    doc.transact().encode_state_as_update_v1(since)
}

fn client(id: u64, document: &[u8]) -> Doc {
    let doc = Doc::with_options(Options {
        client_id: ClientID::new(id),
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    });
    doc.transact_mut()
        .apply_update(Update::decode_v1(document).unwrap())
        .unwrap();
    doc
}

fn map_at(txn: &impl ReadTxn, map: &MapRef, key: &str) -> MapRef {
    let Some(Out::YMap(map)) = map.get(txn, key) else {
        panic!("no Map at {key}");
    };
    map
}

#[test]
fn the_live_handler_takes_the_document() {
    let mut pptx = Pptx::default();
    pptx.master = shape("", &xfrm([0, 0, 10, 10]), "");
    pptx.add("ppt/media/image1.png", png(8, 8));
    let fill = r#"<a:blipFill><a:blip r:embed="rId2"/><a:tile/></a:blipFill>"#;
    // A table of two by two with a merge over its first row.
    let cell = |attributes: &str| {
        let body = "<a:txBody><a:bodyPr/><a:p><a:r><a:t>x</a:t></a:r></a:p></a:txBody>";
        format!("<a:tc {attributes}>{body}<a:tcPr/></a:tc>")
    };
    let top = cell(r#"gridSpan="2""#) + &cell(r#"hMerge="1""#);
    let rows = format!(
        r#"<a:tr h="100">{top}</a:tr><a:tr h="100">{}{}</a:tr>"#,
        cell(""),
        cell("")
    );
    let grid = r#"<a:tblGrid><a:gridCol w="100"/><a:gridCol w="100"/></a:tblGrid>"#;
    let table = format!(
        r#"<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="t"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="200" cy="200"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>{grid}{rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>"#
    );
    let notes = "ppt/notesSlides/notesSlide1.xml";
    let said = words(&format!("<a:p>{}</a:p>", run(r#"b="1""#, "Say this")));
    let said = shape(r#"<p:ph type="body" idx="1"/>"#, "", &said);
    pptx.add(notes, part("notes", "", &tree(&said)));
    let shapes = picture("rId2")
        + &shape("", &format!("{}{fill}", xfrm([0, 0, 1, 1])), "")
        + &table
        + &text_box(&["one", "two"]);
    pptx.slide_with(
        "",
        &shapes,
        "<p:transition><p:wipe/></p:transition>",
        &[
            Rel::Part("image", "ppt/media/image1.png"),
            Rel::Part("notesSlide", notes),
        ],
    );
    let read = achilles_slide_files::read_pptx(&pptx.build()).unwrap();

    // The importer adds the `images` entries, once it has stored the pictures.
    let importer = client(2, &read.update);
    let images = importer.get_or_insert_map("images");
    for picture in &read.pictures {
        let src = "/v1/blobs/00000000-0000-0000-0000-000000000001";
        let entry = vec![
            Any::from(src),
            Any::from(f64::from(picture.width)),
            Any::from(f64::from(picture.height)),
        ];
        images.insert(
            &mut importer.transact_mut(),
            picture.id.as_str(),
            Any::Array(entry.into()),
        );
    }
    let stored = update_of(&importer, &StateVector::default());
    assert!(stored.len() <= MAX_DOCUMENT_BYTES);
    assert!(WireUpdate::decode(&stored).unwrap().iter_blocks().count() <= MAX_BLOCKS);
    let projected = deck(&stored);
    assert_eq!(projected.images.len(), read.pictures.len());
    let slide = projected.slides.first().unwrap();
    assert_eq!(slide.transition.kind, "wipe");
    assert_eq!(slide.notes.first().map(|note| note.runs.len()), Some(1));
    let merged = slide.page.elements.iter().find_map(|e| match &e.content {
        Content::Table(table) => Some(table.merges.len()),
        _ => None,
    });
    assert_eq!(merged, Some(1));

    let doc = document(&stored);
    let handler = SlidesHandler::new();
    let mut state = handler.room_state(&doc);
    assert!(!is_poisoned(&*state));

    let editor = client(44, &stored);
    let since = editor.transact().state_vector();
    let pages = editor.get_or_insert_map("pages");
    let element = slide.page.elements.last().unwrap();
    let mut txn = editor.transact_mut();
    let page = map_at(&txn, &pages, &slide.page.id);
    let elements = map_at(&txn, &page, "elements");
    let element = map_at(&txn, &elements, &element.id);
    element.insert(&mut txn, "name", "renamed");
    drop(txn);
    let edit = update_of(&editor, &since);

    let wire = WireUpdate::decode(&edit).unwrap();
    handler.check_update(&doc, &wire, &mut *state).unwrap();
    let mut recorder = ChangeRecorder::start(&doc, handler.roots());
    recorder
        .apply(&doc, Update::decode_v1(&edit).unwrap())
        .unwrap();
    handler
        .validate_changes(&doc, &recorder.finish(), &mut *state)
        .unwrap();
}

#[test]
fn a_line_takes_no_placeholder() {
    let line = r#"<a:prstGeom prst="line"/>"#;
    let ph = r#"<p:ph idx="1"/>"#;
    let placed = format!("{}{line}", xfrm([0, 0, 9, 9]));
    // The second has no box of its own, and a line takes none from a layout.
    let shapes = shape(ph, &placed, "") + &shape(ph, line, "");
    let (read, deck) = read(&one_slide(&shapes));

    assert!(!is_poisoned(
        &*SlidesHandler::new().room_state(&document(&read.update))
    ));
    let slide = slide(&deck, 0);
    assert_eq!(slide.page.elements.len(), 1);
    assert_eq!(element(slide, 0).placeholder, None);
    assert_eq!(dropped(&read), [("other", 1)]);
}

#[test]
fn a_presentation_without_slides_is_a_deck_without_slides() {
    for unlisted in [false, true] {
        let mut pptx = Pptx::default();
        pptx.unlisted = unlisted;
        let (read, deck) = read(&pptx.build());
        assert!(deck.slides.is_empty());
        assert_eq!((deck.masters.len(), deck.layouts.len()), (1, 1));

        let state = SlidesHandler::new().room_state(&document(&read.update));
        assert!(!is_poisoned(&*state));
        let written =
            achilles_slide_files::write_pptx(&deck, "Deck", BTreeMap::new(), 1 << 28).unwrap();
        let (_, again) = read_support::read(&written.bytes);
        assert!(again.slides.is_empty());
    }
}
