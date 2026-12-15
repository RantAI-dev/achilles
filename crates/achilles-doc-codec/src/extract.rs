//! Read-only extractors: plain text, checklist items, blob refs, mentions.

use std::collections::BTreeSet;

use crate::cv::truncate_bytes;
use crate::url::parse_blob_ref;
use crate::{ChecklistItem, PmNode, YNode};

fn mention_label(node: &PmNode) -> String {
    let id = node.attrs.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let label = node.attrs.get("label").and_then(|v| v.as_str());
    match label {
        Some(label) if !label.is_empty() => format!("@{label}"),
        _ => format!("@{id}"),
    }
}

/// Inline text of one node (used inside textblocks and cells).
fn inline_text(node: &PmNode, depth: usize) -> String {
    if depth > 64 {
        return String::new();
    }
    match node.kind.as_str() {
        "text" => node.text.clone().unwrap_or_default(),
        "hardBreak" => "\n".to_string(),
        "mention" => mention_label(node),
        "image" => node
            .attrs
            .get("alt")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        _ => node
            .content
            .iter()
            .map(|child| inline_text(child, depth + 1))
            .collect(),
    }
}

/// Plain text of a block subtree; `exclude_task_lists` drops nested task
/// subtrees (used for a task item's own text).
fn block_text(node: &PmNode, depth: usize, exclude_task_lists: bool) -> String {
    if depth > 64 {
        return String::new();
    }
    match node.kind.as_str() {
        "paragraph" | "heading" | "codeBlock" => inline_text(node, depth),
        "image" => node
            .attrs
            .get("alt")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        "horizontalRule" => String::new(),
        "table" => {
            let rows: Vec<String> = node
                .content
                .iter()
                .map(|row| {
                    row.content
                        .iter()
                        .map(|cell| cell_text(cell, depth + 1, exclude_task_lists))
                        .filter(|t| !t.is_empty())
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .filter(|t| !t.is_empty())
                .collect();
            rows.join("\n")
        }
        _ => {
            let parts: Vec<String> = node
                .content
                .iter()
                .filter(|child| !(exclude_task_lists && child.kind == "taskList"))
                .map(|child| block_text(child, depth + 1, exclude_task_lists))
                .filter(|t| !t.is_empty())
                .collect();
            parts.join("\n")
        }
    }
}

fn cell_text(node: &PmNode, depth: usize, exclude_task_lists: bool) -> String {
    let parts: Vec<String> = node
        .content
        .iter()
        .map(|child| block_text(child, depth + 1, exclude_task_lists))
        .filter(|t| !t.is_empty())
        .collect();
    parts.join(" ")
}

/// Extracts searchable plain text truncated to at most `max_bytes` UTF-8
/// bytes on a char boundary.
pub fn plain_text(doc: &PmNode, max_bytes: usize) -> String {
    if max_bytes == 0 {
        return String::new();
    }
    let text = block_text(doc, 0, false);
    truncate_bytes(&text, max_bytes)
}

/// Extracts every `taskItem` in preorder with text, nesting depth, and
/// duplicate-id flags. Iterative heap walk so arbitrarily deep
/// unvalidated trees cannot overflow the call stack.
pub fn checklist(doc: &PmNode) -> Vec<ChecklistItem> {
    let mut out: Vec<ChecklistItem> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut stack: Vec<(&PmNode, usize)> = vec![(doc, 0)];
    while let Some((node, task_depth)) = stack.pop() {
        let child_depth = if node.kind == "taskItem" {
            let id = node
                .attrs
                .get("id")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            let checked = node
                .attrs
                .get("checked")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let duplicate_id = id.as_ref().is_some_and(|id| !seen.insert(id.clone()));
            out.push(ChecklistItem {
                id,
                checked,
                text: block_text(node, 0, true),
                depth: task_depth,
                duplicate_id,
            });
            task_depth + 1
        } else {
            task_depth
        };
        for child in node.content.iter().rev() {
            stack.push((child, child_depth));
        }
    }
    out
}

/// Extracts the deduplicated set of lowercase blob UUIDs from `image` nodes.
pub fn blob_refs(doc: &PmNode) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut stack = vec![doc];
    while let Some(node) = stack.pop() {
        if node.kind == "image"
            && let Some(src) = node.attrs.get("src").and_then(|v| v.as_str())
            && let Some(uuid) = parse_blob_ref(src)
        {
            out.insert(uuid.to_string());
        }
        stack.extend(node.content.iter());
    }
    out
}

/// Extracts the deduplicated set of lowercase blob UUIDs from Y `image`s.
pub fn blob_refs_y(nodes: &[YNode]) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut stack: Vec<&YNode> = nodes.iter().collect();
    while let Some(node) = stack.pop() {
        if let YNode::Element {
            name,
            attrs,
            children,
        } = node
        {
            if name == "image"
                && let Some(crate::YAny::String(src)) = attrs.get("src")
                && let Some(uuid) = parse_blob_ref(src)
            {
                out.insert(uuid.to_string());
            }
            stack.extend(children.iter());
        }
    }
    out
}

/// Extracts the deduplicated set of lowercase user UUIDs from `mention`s.
pub fn mentions(doc: &PmNode) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut stack = vec![doc];
    while let Some(node) = stack.pop() {
        if node.kind == "mention"
            && let Some(id) = node.attrs.get("id").and_then(|v| v.as_str())
        {
            out.insert(id.to_string());
        }
        stack.extend(node.content.iter());
    }
    out
}

#[cfg(test)]
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use super::checklist;
    use crate::PmNode;
    use std::collections::BTreeMap;

    fn node(kind: &str, content: Vec<PmNode>) -> PmNode {
        PmNode {
            kind: kind.to_string(),
            attrs: BTreeMap::new(),
            content,
            text: None,
            marks: Vec::new(),
        }
    }

    #[test]
    fn deep_task_nesting_checklist_is_iterative() {
        let mut inner = node(
            "taskItem",
            vec![node(
                "paragraph",
                vec![PmNode {
                    kind: "text".to_string(),
                    attrs: BTreeMap::new(),
                    content: Vec::new(),
                    text: Some("leaf".to_string()),
                    marks: Vec::new(),
                }],
            )],
        );
        for _ in 0..2_000 {
            inner = node("taskItem", vec![node("taskList", vec![inner])]);
        }
        let doc = node("doc", vec![node("taskList", vec![inner])]);
        let items = checklist(&doc);
        assert_eq!(items.len(), 2_001);
        let last = items.last().expect("last item");
        assert_eq!(last.depth, 2_000);
        assert_eq!(last.text, "leaf");
        let first = items.first().expect("first item");
        assert_eq!(first.depth, 0);
    }
}
