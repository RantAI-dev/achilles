//! The handler the server builds bounds the work of one update.

use achilles_crdt::{CrdtAssetHandler, HandlerViolation, WireUpdate, new_document};
use sqlx::PgPool;
use yrs::updates::decoder::Decode;
use yrs::{
    Doc, ReadTxn, StateVector, Text, Transact, Update, XmlElementPrelim, XmlElementRef,
    XmlFragment, XmlOut, XmlTextPrelim,
};

use crate::DocsHandler;
use crate::room_state::DocsRoomState;

const PARAGRAPHS: u32 = 600;

fn document() -> Doc {
    let doc = new_document();
    let root = doc.get_or_insert_xml_fragment("default");
    let mut txn = doc.transact_mut();
    for at in 0..PARAGRAPHS {
        let block: XmlElementRef = root.insert(&mut txn, at, XmlElementPrelim::empty("paragraph"));
        block.push_back(&mut txn, XmlTextPrelim::new("colour"));
    }
    drop(txn);
    doc
}

/// One replace-all of a client that has loaded `doc`: "colour" becomes "color" everywhere.
fn replace_all(doc: &Doc) -> WireUpdate {
    let client = new_document();
    let stored = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let root = client.get_or_insert_xml_fragment("default");
    let mut txn = client.transact_mut();
    let stored = Update::decode_v1(&stored).unwrap();
    txn.apply_update(stored).unwrap();
    drop(txn);
    let before = client.transact().state_vector();
    let mut txn = client.transact_mut();
    for at in 0..PARAGRAPHS {
        let Some(XmlOut::Element(block)) = root.get(&txn, at) else {
            panic!("no paragraph at {at}");
        };
        let Some(XmlOut::Text(text)) = block.get(&txn, 0) else {
            panic!("no text at {at}");
        };
        text.remove_range(&mut txn, 4, 1);
    }
    drop(txn);
    let update = client.transact().encode_state_as_update_v1(&before);
    WireUpdate::decode(&update).unwrap()
}

/// The answer to the replace-all, with each client's block list `longer` than the document has it.
fn answer(longer: u32) -> Result<(), HandlerViolation> {
    let pool = PgPool::connect_lazy("postgres://achilles:achilles@127.0.0.1:1/unused").unwrap();
    let handler = DocsHandler::new(pool);
    let doc = document();
    let mut state = handler.room_state(&doc);
    let docs = state.downcast_mut::<DocsRoomState>().unwrap();
    docs.block_index.lengthen_lists(longer);
    handler
        .check_update(&doc, &replace_all(&doc), &mut *state)
        .map(drop)
}

#[tokio::test]
async fn the_handler_the_server_builds_refuses_past_its_bound() {
    assert_eq!(answer(0), Ok(()));
    assert_eq!(answer(1 << 21), Err(HandlerViolation::TooCostly));
}
