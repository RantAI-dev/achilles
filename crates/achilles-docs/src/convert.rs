//! The yrs to `YNode` bridge (W4-3). A Docs root fragment becomes the neutral tree
//! that achilles-doc-codec validates. A shape the Yjs rules do not describe is an error, never a
//! skipped child, so a bad child next to a good one still fails.

use std::collections::BTreeMap;

use achilles_doc_codec::{YAny, YNode, YRun};
use yrs::branch::{Branch, BranchPtr};
use yrs::types::Attrs;
use yrs::{
    Any, Assoc, BranchID, ID, Number, Out, ReadTxn, StickyIndex, Text, Xml, XmlElementRef,
    XmlFragment, XmlFragmentRef, XmlOut, XmlTextRef,
};

/// The nesting limit of the conversion (plan item 3). Anything deeper is `TooDeep`. A top-level
/// block is at depth 1.
pub const MAX_DEPTH: usize = 64;

/// Why a fragment cannot be converted. Carries no document content.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ConvertError {
    /// A child, a text insert or an attribute is not plain Yjs XML: a map, an `Any` child, a
    /// subdocument, a shared type inside text, or an attribute value that is not a plain `Any`.
    #[error("node is not plain Yjs XML")]
    Unsupported,
    /// Nesting is deeper than `MAX_DEPTH`.
    #[error("nesting is too deep")]
    TooDeep,
}

/// One top-level block: the yrs item id that keys its node count in the room, and its node.
#[derive(Debug, Clone, PartialEq)]
pub struct Block {
    pub id: ID,
    pub node: YNode,
}

/// The yrs item id of every child of `fragment`, in order, whatever its kind. The XML children come
/// from the children iterator in one pass; a non-XML child stops that iterator, and each position
/// from there on takes the id its sticky index gives. A stored document has no non-XML child, so
/// the sticky lookups only run for a document that was never accepted.
pub fn block_ids(fragment: &XmlFragmentRef, txn: &impl ReadTxn) -> Vec<ID> {
    let len = fragment.len(txn);
    let mut ids: Vec<ID> = fragment
        .children(txn)
        .filter_map(|child| node_id(&child))
        .collect();
    let branch: &Branch = fragment.as_ref();
    let branch = BranchPtr::from(branch);
    for index in (ids.len() as u32)..len {
        if let Some(id) = StickyIndex::at(txn, branch, index, Assoc::After)
            .and_then(|sticky| sticky.id().copied())
        {
            ids.push(id);
        }
    }
    ids
}

/// The top-level block at `index`, converted. `Ok(None)` when `index` is past the last child. An
/// unsupported child is an error even when its siblings are valid.
pub fn block_at(
    fragment: &XmlFragmentRef,
    index: u32,
    txn: &impl ReadTxn,
) -> Result<Option<Block>, ConvertError> {
    if index >= fragment.len(txn) {
        return Ok(None);
    }
    // `get` is None for a non-XML child at `index`, which is the same answer as a missing one.
    let child = fragment.get(txn, index).ok_or(ConvertError::Unsupported)?;
    Ok(Some(Block {
        id: node_id(&child).ok_or(ConvertError::Unsupported)?,
        node: convert_child(&child, 1, txn)?,
    }))
}

/// The top-level block whose branch is `branch`, converted. `Ok(None)` when `branch` is not
/// a nested branch. Callers check the branch is not deleted and is an element before the
/// cast inside, never by position: a touched block is found by id, not scanned for.
pub fn block_by_id(branch: BranchPtr, txn: &impl ReadTxn) -> Result<Option<Block>, ConvertError> {
    let BranchID::Nested(id) = branch.id() else {
        return Ok(None);
    };
    let element = XmlElementRef::from(branch);
    Ok(Some(Block {
        id,
        node: convert_element(&element, 1, txn)?,
    }))
}

/// Every top-level child of `fragment`, converted in order, each with its item id. Errors when any
/// child is not an XML node, even one followed by valid siblings. Used for the room's initial load
/// and the fixture tests; a change converts only its own blocks through `block_at`.
pub fn fragment_blocks(
    fragment: &XmlFragmentRef,
    txn: &impl ReadTxn,
) -> Result<Vec<Block>, ConvertError> {
    let children: Vec<XmlOut> = fragment.children(txn).collect();
    if children.len() != fragment.len(txn) as usize {
        return Err(ConvertError::Unsupported);
    }
    children
        .iter()
        .map(|child| {
            Ok(Block {
                id: node_id(child).ok_or(ConvertError::Unsupported)?,
                node: convert_child(child, 1, txn)?,
            })
        })
        .collect()
}

/// Every top-level child of `fragment`, converted in order. Used for whole documents (extraction and
/// the fixture tests); a change converts only its own blocks through `block_at`.
pub fn fragment_to_ynodes(
    fragment: &XmlFragmentRef,
    txn: &impl ReadTxn,
) -> Result<Vec<YNode>, ConvertError> {
    Ok(fragment_blocks(fragment, txn)?
        .into_iter()
        .map(|block| block.node)
        .collect())
}

/// The item id of an XML child, which is its branch's nested id. A root branch is never a child.
fn node_id(child: &XmlOut) -> Option<ID> {
    match child.as_ptr().id() {
        BranchID::Nested(id) => Some(id),
        BranchID::Root(_) => None,
    }
}

fn convert_child(child: &XmlOut, depth: usize, txn: &impl ReadTxn) -> Result<YNode, ConvertError> {
    if depth > MAX_DEPTH {
        return Err(ConvertError::TooDeep);
    }
    match child {
        XmlOut::Element(element) => convert_element(element, depth, txn),
        XmlOut::Text(text) => {
            // One node only here: a text child of an element expands into several in
            // `convert_element`; at the top level a multi-node text is unsupported.
            let mut nodes = convert_text(text, depth, txn)?;
            if nodes.len() == 1 {
                Ok(nodes.pop().unwrap_or(YNode::Embed))
            } else {
                Err(ConvertError::Unsupported)
            }
        }
        // A fragment nested in a fragment is not a Yjs node the schema has.
        XmlOut::Fragment(_) => Err(ConvertError::Unsupported),
    }
}

fn convert_element(
    element: &XmlElementRef,
    depth: usize,
    txn: &impl ReadTxn,
) -> Result<YNode, ConvertError> {
    if depth > MAX_DEPTH {
        return Err(ConvertError::TooDeep);
    }
    let name = element
        .try_tag()
        .ok_or(ConvertError::Unsupported)?
        .to_string();
    let mut attrs = BTreeMap::new();
    for (key, value) in element.attributes(txn) {
        let Out::Any(any) = value else {
            return Err(ConvertError::Unsupported);
        };
        attrs.insert(key.to_owned(), any_to_yany(&any, depth)?);
    }
    let children: Vec<XmlOut> = element.children(txn).collect();
    if children.len() != element.len(txn) as usize {
        return Err(ConvertError::Unsupported);
    }
    let mut converted: Vec<YNode> = Vec::new();
    for child in &children {
        match child {
            // A text expands into its runs and any embedded inline elements.
            XmlOut::Text(text) => converted.extend(convert_text(text, depth + 1, txn)?),
            other => converted.push(convert_child(other, depth + 1, txn)?),
        }
    }
    let children = converted;
    Ok(YNode::Element {
        name,
        attrs,
        children,
    })
}

/// The nodes of one XmlText: one text node per run of formatted chunks, with an
/// embedded element (hardBreak, mention) as its own inline element node between them.
/// A non-string scalar value in the text makes the whole text an `Embed`, which the
/// codec refuses. As a second line of defence behind the grammar, a text with
/// attributes is refused, and so is a text whose length is not the sum of its chunks:
/// the diff view drops trailing format items and some countable kinds, so a mismatch
/// means a child went unseen. The length is counted in UTF-16 units, the only offset
/// kind a checked document uses (`room_state` refuses the others), so a dropped chunk
/// falls short of the stored length.
fn convert_text(
    text: &XmlTextRef,
    depth: usize,
    txn: &impl ReadTxn,
) -> Result<Vec<YNode>, ConvertError> {
    // Every edge counts: an embed inside this text recurses through here, so checking
    // only convert_child would let alternating text and embed nesting run unbounded.
    if depth > MAX_DEPTH {
        return Err(ConvertError::TooDeep);
    }
    if text.attributes(txn).next().is_some() {
        return Err(ConvertError::Unsupported);
    }
    let mut nodes: Vec<YNode> = Vec::new();
    let mut runs: Vec<YRun> = Vec::new();
    let mut scalar_embed = false;
    let mut utf16 = 0_usize;
    for chunk in text.diff(txn, |_| ()) {
        match chunk.insert {
            Out::Any(Any::String(value)) => {
                utf16 += value.encode_utf16().count();
                let format = match chunk.attributes {
                    Some(attributes) => format_of(&attributes, depth)?,
                    None => BTreeMap::new(),
                };
                runs.push(YRun {
                    text: value.to_string(),
                    format,
                });
            }
            Out::YXmlElement(element) => {
                utf16 += 1;
                if !runs.is_empty() {
                    nodes.push(YNode::Text {
                        runs: std::mem::take(&mut runs),
                    });
                }
                nodes.push(convert_element(&element, depth + 1, txn)?);
            }
            Out::Any(_) => {
                scalar_embed = true;
                utf16 += 1;
            }
            _ => return Err(ConvertError::Unsupported),
        }
    }
    let len = usize::try_from(text.len(txn)).unwrap_or(usize::MAX);
    if len != utf16 {
        return Err(ConvertError::Unsupported);
    }
    if scalar_embed {
        return Ok(vec![YNode::Embed]);
    }
    if !runs.is_empty() {
        nodes.push(YNode::Text { runs });
    }
    if nodes.is_empty() {
        // An empty XmlText is still one node: dropping it would let a leaf hold
        // invisible text and let empties bypass the node budget. Inside a textblock
        // it projects to nothing, so a paragraph emptied by deletion stays honest.
        nodes.push(YNode::Text { runs: Vec::new() });
    }
    Ok(nodes)
}

fn format_of(attributes: &Attrs, depth: usize) -> Result<BTreeMap<String, YAny>, ConvertError> {
    attributes
        .iter()
        .map(|(key, value)| Ok((key.to_string(), any_to_yany(value, depth + 1)?)))
        .collect()
}

/// A plain `Any` as a `YAny`. `Undefined` reads as null, as the codec treats a null attribute as
/// absent. A buffer has no `YAny` form, so it is unsupported.
fn any_to_yany(value: &Any, depth: usize) -> Result<YAny, ConvertError> {
    if depth > MAX_DEPTH {
        return Err(ConvertError::TooDeep);
    }
    Ok(match value {
        Any::Null | Any::Undefined => YAny::Null,
        Any::Bool(flag) => YAny::Bool(*flag),
        Any::Number(Number::Int(int)) => YAny::BigInt(*int),
        Any::Number(Number::Float(float)) => YAny::Number(*float),
        Any::String(text) => YAny::String(text.to_string()),
        Any::Array(items) => YAny::Array(
            items
                .iter()
                .map(|item| any_to_yany(item, depth + 1))
                .collect::<Result<Vec<YAny>, ConvertError>>()?,
        ),
        Any::Map(entries) => YAny::Map(
            entries
                .iter()
                .map(|(key, item)| Ok((key.clone(), any_to_yany(item, depth + 1)?)))
                .collect::<Result<BTreeMap<String, YAny>, ConvertError>>()?,
        ),
        Any::Buffer(_) => return Err(ConvertError::Unsupported),
    })
}
