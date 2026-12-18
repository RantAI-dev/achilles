//! A Yjs peer built with yrs: the client side of the room tests. Every write returns the update it
//! made, the bytes a client would send. The shape is the Docs shape: a `default` XML fragment of
//! `paragraph` elements holding text.

use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{
    ClientID, Doc, GetString, Options, ReadTxn, StateVector, Text, Transact, TransactionMut,
    Update, Xml, XmlElementPrelim, XmlFragment, XmlFragmentRef, XmlOut, XmlTextPrelim,
};

use super::handler::ROOT;

/// One client's document. `client_id` is the yrs client id its writes carry.
pub struct Peer {
    doc: Doc,
}

impl Peer {
    pub fn new(client_id: u64) -> Self {
        Self {
            doc: Doc::with_options(Options {
                client_id: ClientID::new(client_id),
                ..Options::default()
            }),
        }
    }

    /// The whole document as one update.
    pub fn full_state(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    /// The state vector, in Yjs v1 bytes.
    pub fn state_vector(&self) -> Vec<u8> {
        self.doc.transact().state_vector().encode_v1()
    }

    /// Applies an update someone else wrote, as this client would after a SYNC.
    pub fn apply(&self, update: &[u8]) {
        let update = Update::decode_v1(update).expect("a valid Yjs update");
        self.doc
            .transact_mut()
            .apply_update(update)
            .expect("the update applies cleanly");
    }

    /// Inserts a paragraph holding `text` at index 0. Returns the update of the change.
    pub fn paragraph_at_start(&self, text: &str) -> Vec<u8> {
        self.edit(|txn, fragment| {
            let block = fragment.insert(txn, 0, XmlElementPrelim::empty("paragraph"));
            block.push_back(txn, XmlTextPrelim::new(text));
        })
    }

    /// Appends a paragraph holding `text`. Returns the update of the change.
    pub fn paragraph(&self, text: &str) -> Vec<u8> {
        self.edit(|txn, fragment| {
            let block = fragment.push_back(txn, XmlElementPrelim::empty("paragraph"));
            block.push_back(txn, XmlTextPrelim::new(text));
        })
    }

    /// Appends a paragraph whose `ref` attribute names blob `blob`.
    pub fn paragraph_referencing(&self, blob: Uuid) -> Vec<u8> {
        self.edit(|txn, fragment| {
            let block = fragment.push_back(txn, XmlElementPrelim::empty("paragraph"));
            block.insert_attribute(txn, "ref", blob.to_string());
        })
    }

    /// Appends an element named `bad`, which no kind allows.
    pub fn bad_element(&self) -> Vec<u8> {
        self.edit(|txn, fragment| {
            fragment.push_back(txn, XmlElementPrelim::empty("bad"));
        })
    }

    /// Deletes `len` characters from index `index` in the first paragraph's text. The update
    /// carries only a delete set: no new item, so the state vector does not move.
    pub fn delete_in_first_paragraph(&self, index: u32, len: u32) -> Vec<u8> {
        self.edit(|txn, fragment| {
            let block = fragment
                .children(txn)
                .next()
                .expect("the peer has a paragraph");
            if let XmlOut::Element(element) = block {
                for child in element.children(txn) {
                    if let XmlOut::Text(text) = child {
                        text.remove_range(txn, index, len);
                        break;
                    }
                }
            }
        })
    }

    /// Removes the first top-level block. The update only deletes, so it adds no item.
    pub fn delete_first_block(&self) -> Vec<u8> {
        self.edit(|txn, fragment| {
            fragment.remove_range(txn, 0, 1);
        })
    }

    /// The text of each top-level paragraph, in order.
    pub fn texts(&self) -> Vec<String> {
        let fragment = self.doc.get_or_insert_xml_fragment(ROOT);
        let txn = self.doc.transact();
        fragment
            .children(&txn)
            .map(|block| match block {
                XmlOut::Element(element) => element
                    .children(&txn)
                    .filter_map(|child| match child {
                        XmlOut::Text(text) => Some(text.get_string(&txn)),
                        _ => None,
                    })
                    .collect::<String>(),
                _ => String::new(),
            })
            .collect()
    }

    /// Runs `change` on the fragment and returns the update it made.
    fn edit(&self, change: impl FnOnce(&mut TransactionMut, &XmlFragmentRef)) -> Vec<u8> {
        let before = self.doc.transact().state_vector();
        {
            let fragment = self.doc.get_or_insert_xml_fragment(ROOT);
            let mut txn = self.doc.transact_mut();
            change(&mut txn, &fragment);
        }
        self.doc.transact().encode_state_as_update_v1(&before)
    }
}
