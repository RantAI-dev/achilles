//! The converter's own rules: the depth bound, a shared type inside text, and the formatted runs.

use achilles_doc_codec::{YAny, YNode, YRun};
use yrs::types::Attrs;
use yrs::{Any, Doc, MapPrelim, Text, Transact, Xml, XmlElementPrelim, XmlFragment, XmlTextPrelim};

use crate::ROOT;
use crate::convert::{ConvertError, MAX_DEPTH, block_at, fragment_to_ynodes};

/// A document whose one top-level block is `levels` blockquotes deep.
fn nested_blockquotes(levels: usize) -> Doc {
    let doc = achilles_crdt::new_document();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    let mut txn = doc.transact_mut();
    let mut parent = fragment.push_back(&mut txn, XmlElementPrelim::empty("blockquote"));
    for _ in 1..levels {
        parent = parent.push_back(&mut txn, XmlElementPrelim::empty("blockquote"));
    }
    drop(txn);
    doc
}

#[test]
fn a_block_nested_to_the_depth_bound_converts_and_one_level_more_is_too_deep() {
    let at_bound = nested_blockquotes(MAX_DEPTH);
    let fragment = at_bound.get_or_insert_xml_fragment(ROOT);
    let txn = at_bound.transact();
    assert!(block_at(&fragment, 0, &txn).unwrap().is_some());

    let past_bound = nested_blockquotes(MAX_DEPTH + 1);
    let fragment = past_bound.get_or_insert_xml_fragment(ROOT);
    let txn = past_bound.transact();
    assert_eq!(block_at(&fragment, 0, &txn), Err(ConvertError::TooDeep));
}

#[test]
fn a_shared_type_inside_text_is_unsupported_in_the_converter() {
    let doc = achilles_crdt::new_document();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    {
        let mut txn = doc.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("ab"));
        text.insert_embed(&mut txn, 1, MapPrelim::default());
    }
    let txn = doc.transact();
    assert_eq!(block_at(&fragment, 0, &txn), Err(ConvertError::Unsupported));
}

#[test]
fn a_non_string_value_inside_text_becomes_an_embed_node() {
    let doc = achilles_crdt::new_document();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    {
        let mut txn = doc.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("ab"));
        text.insert_embed(&mut txn, 1, Any::Bool(true));
    }
    let txn = doc.transact();
    let block = block_at(&fragment, 0, &txn).unwrap().unwrap();
    let YNode::Element { ref children, .. } = block.node else {
        panic!("the block is an element");
    };
    assert_eq!(children, &vec![YNode::Embed]);
}

#[test]
fn an_empty_xml_text_converts_to_one_empty_text_node() {
    // The node budget counts it (y_stats reads one for an empty run list), while the
    // projection drops it: an emptied paragraph stays honest but cannot hide texts.
    let doc = achilles_crdt::new_document();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    {
        let mut txn = doc.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        paragraph.push_back(&mut txn, XmlTextPrelim::new(""));
    }
    let txn = doc.transact();
    let block = block_at(&fragment, 0, &txn).unwrap().unwrap();
    let YNode::Element { ref children, .. } = block.node else {
        panic!("the block is an element");
    };
    assert_eq!(children, &vec![YNode::Text { runs: Vec::new() }]);
    assert_eq!(
        achilles_doc_codec::y_stats(std::slice::from_ref(&block.node)).nodes,
        2
    );
}

#[test]
fn formatted_chunks_keep_each_format_key_and_value() {
    let doc = achilles_crdt::new_document();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    {
        let mut txn = doc.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text = paragraph.push_back(&mut txn, XmlTextPrelim::new(""));
        text.insert(&mut txn, 0, "plain ");
        let bold = Attrs::from([("bold".into(), Any::from(true))]);
        text.insert_with_attributes(&mut txn, 6, "strong", bold);
    }
    let txn = doc.transact();
    let nodes = fragment_to_ynodes(&fragment, &txn).unwrap();
    let YNode::Element { children, .. } = &nodes[0] else {
        panic!("the block is an element");
    };
    let YNode::Text { runs } = &children[0] else {
        panic!("the child is a text");
    };
    assert_eq!(
        runs,
        &vec![
            YRun {
                text: "plain ".into(),
                format: Default::default(),
            },
            YRun {
                text: "strong".into(),
                format: [("bold".to_owned(), YAny::Bool(true))]
                    .into_iter()
                    .collect(),
            },
        ]
    );
}

#[test]
fn a_text_with_attributes_is_unsupported_in_the_converter() {
    let doc = achilles_crdt::new_document();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    {
        let mut txn = doc.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("hi"));
        text.insert_attribute(&mut txn, "lang", "en");
    }
    let txn = doc.transact();
    assert_eq!(block_at(&fragment, 0, &txn), Err(ConvertError::Unsupported));
}

#[test]
fn an_attribute_that_is_not_a_plain_any_is_unsupported() {
    let doc = achilles_crdt::new_document();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    {
        let mut txn = doc.transact_mut();
        let element = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        element.insert_attribute(&mut txn, "data", MapPrelim::default());
    }
    let txn = doc.transact();
    assert_eq!(block_at(&fragment, 0, &txn), Err(ConvertError::Unsupported));
}

/// A paragraph whose text embeds a hardBreak whose text embeds another, `levels` deep:
/// each level crosses two converter edges (text, element), so the bound is hit at
/// level 32 (the 32nd element sits at depth 65) while 31 still converts.
fn nested_hardbreaks(levels: usize) -> Doc {
    let doc = achilles_crdt::new_document();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    let mut txn = doc.transact_mut();
    let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
    let mut text = paragraph.push_back(&mut txn, XmlTextPrelim::new(""));
    for _ in 0..levels {
        let element = text.insert_embed(&mut txn, 0, XmlElementPrelim::empty("hardBreak"));
        text = element.push_back(&mut txn, XmlTextPrelim::new(""));
    }
    drop(txn);
    doc
}

#[test]
fn alternating_text_and_embed_nesting_past_the_depth_bound_is_too_deep() {
    let at_bound = nested_hardbreaks(31);
    let fragment = at_bound.get_or_insert_xml_fragment(ROOT);
    let txn = at_bound.transact();
    assert!(block_at(&fragment, 0, &txn).unwrap().is_some());

    let past_bound = nested_hardbreaks(32);
    let fragment = past_bound.get_or_insert_xml_fragment(ROOT);
    let txn = past_bound.transact();
    assert_eq!(block_at(&fragment, 0, &txn), Err(ConvertError::TooDeep));
}
