//! Paste sanitizers for untrusted ProseMirror trees (plan Behaviour 6).

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::content_expr::{self, allowed_map_cached};
use crate::cv::{Cv, Drop, repair_attr, truncate_bytes};
use crate::table_map::repair_table_pm;
use crate::url::{is_lowercase_uuid, parse_blob_ref, validate_url};
use crate::validate::normalize_doc;
use crate::{PmMark, PmNode, Repairs, Schema, schema as load_schema};

pub fn empty_paragraph() -> PmNode {
    PmNode {
        kind: "paragraph".to_string(),
        attrs: BTreeMap::new(),
        content: Vec::new(),
        text: None,
        marks: Vec::new(),
    }
}

fn count_nodes(root: &PmNode) -> usize {
    let mut count = 0usize;
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        count += 1;
        stack.extend(node.content.iter());
    }
    count
}

/// Truncates excess top-level blocks and total nodes past the `Full` limits.
pub fn enforce_limits(children: &mut Vec<PmNode>, schema: &Schema, repairs: &mut Repairs) {
    // `validate_doc` counts the root `doc` node itself, so descendants
    // get a budget of `max_nodes - 1` under a document root.
    let mut total: usize = 1 + children.iter().map(count_nodes).sum::<usize>();
    while !children.is_empty()
        && (children.len() > schema.limits.max_top_level_block_nodes
            || total > schema.limits.max_nodes)
    {
        match children.pop() {
            Some(last) => {
                let dropped = count_nodes(&last);
                total = total.saturating_sub(dropped);
                repairs.truncated_nodes += dropped;
            }
            None => break,
        }
    }
}

/// Truncates the text of one textblock to `limit` UTF-8 bytes.
pub fn truncate_textblock(content: &mut Vec<PmNode>, limit: usize, repairs: &mut Repairs) {
    let mut remaining = limit;
    let mut truncated = false;
    let mut dropping = false;
    let mut kept: Vec<PmNode> = Vec::with_capacity(content.len());
    for mut node in std::mem::take(content) {
        if node.kind != "text" {
            kept.push(node);
            continue;
        }
        if dropping {
            continue;
        }
        let text = node.text.clone().unwrap_or_default();
        if text.len() <= remaining {
            remaining -= text.len();
            kept.push(node);
        } else {
            let cut = truncate_bytes(&text, remaining);
            if !cut.is_empty() {
                node.text = Some(cut);
                kept.push(node);
            }
            truncated = true;
            dropping = true;
            remaining = 0;
        }
    }
    *content = kept;
    if truncated {
        repairs.truncated_text += 1;
    }
}

fn clean_marks(
    node: &PmNode,
    parent: Option<&str>,
    schema: &Schema,
    repairs: &mut Repairs,
) -> Vec<PmMark> {
    if parent == Some("codeBlock") {
        repairs.dropped_marks += node.marks.len();
        return Vec::new();
    }
    let mut out: Vec<PmMark> = Vec::new();
    for mark in &node.marks {
        let Some(mark_spec) = schema.marks.get(&mark.kind) else {
            repairs.dropped_marks += 1;
            continue;
        };
        if out.iter().any(|existing| existing.kind == mark.kind) {
            repairs.dropped_marks += 1;
            continue;
        }
        let mut repaired_map: BTreeMap<String, Cv> = BTreeMap::new();
        let mut drop_mark = false;
        for attr_name in mark.attrs.keys() {
            if !mark_spec.attrs.contains_key(attr_name) {
                repairs.repaired_attrs += 1;
            }
        }
        for (attr_name, attr_spec) in &mark_spec.attrs {
            match mark.attrs.get(attr_name) {
                Some(value) => {
                    let cv = Cv::from_value(value);
                    match repair_attr(attr_spec, &cv, &repaired_map) {
                        Ok(repaired) => {
                            if repaired.repaired {
                                repairs.repaired_attrs += 1;
                            }
                            repaired_map.insert(attr_name.clone(), repaired.value);
                        }
                        Err(Drop) => {
                            drop_mark = true;
                            break;
                        }
                    }
                }
                None => {
                    // A non-nullable attr whose default is null (e.g.
                    // `link.href`) can never be filled: drop the mark.
                    if !attr_spec.nullable && attr_spec.default.is_null() {
                        drop_mark = true;
                        break;
                    }
                    repaired_map.insert(attr_name.clone(), Cv::from_value(&attr_spec.default));
                }
            }
        }
        if drop_mark {
            repairs.dropped_marks += 1;
            continue;
        }
        let attrs = repaired_map
            .into_iter()
            .map(|(k, v)| (k, v.to_value()))
            .collect();
        out.push(PmMark {
            kind: mark.kind.clone(),
            attrs,
        });
    }
    if out.iter().any(|mark| mark.kind == "code") && out.len() > 1 {
        let dropped = out.len() - 1;
        repairs.dropped_marks += dropped;
        out.retain(|mark| mark.kind == "code");
    }
    out
}

fn convert_external_image(node: &PmNode, limit: usize, repairs: &mut Repairs) -> PmNode {
    repairs.dropped_nodes += 1;
    let src = node
        .attrs
        .get("src")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let alt = node.attrs.get("alt").and_then(|v| v.as_str()).unwrap_or("");
    let label = if alt.is_empty() {
        src.clone()
    } else {
        alt.to_string()
    };
    let marks = if validate_url(&src).is_ok() {
        vec![PmMark {
            kind: "link".to_string(),
            attrs: BTreeMap::from([("href".to_string(), serde_json::Value::String(src))]),
        }]
    } else {
        Vec::new()
    };
    let text = PmNode {
        kind: "text".to_string(),
        attrs: BTreeMap::new(),
        content: Vec::new(),
        text: Some(label),
        marks,
    };
    let mut out = PmNode {
        kind: "paragraph".to_string(),
        attrs: BTreeMap::new(),
        content: vec![text],
        text: None,
        marks: Vec::new(),
    };
    // The converted paragraph is a textblock: a huge `alt` must still
    // respect `maxTextblockBytes` or the result fails `validate_doc`.
    truncate_textblock(&mut out.content, limit, repairs);
    out
}

fn sanitize_node(
    node: &PmNode,
    depth: usize,
    parent: Option<&str>,
    schema: &Schema,
    allowed: &HashMap<String, BTreeSet<String>>,
    repairs: &mut Repairs,
) -> Option<PmNode> {
    let Some(spec) = schema.nodes.get(&node.kind) else {
        repairs.dropped_nodes += 1;
        return None;
    };
    if depth > schema.limits.max_depth && node.kind != "text" {
        repairs.dropped_nodes += 1;
        return None;
    }
    // External images become a paragraph carrying a link (or plain text).
    if node.kind == "image"
        && let Some(src) = node.attrs.get("src").and_then(|v| v.as_str())
        && parse_blob_ref(src).is_none()
    {
        return Some(convert_external_image(
            node,
            schema.limits.max_textblock_bytes,
            repairs,
        ));
    }
    // A mention without a valid `id` aliases to `@<label>` text (or is
    // dropped when it has no label), matching the editor's rendering.
    if node.kind == "mention" {
        let valid_id = node
            .attrs
            .get("id")
            .and_then(|v| v.as_str())
            .is_some_and(is_lowercase_uuid);
        if !valid_id {
            repairs.dropped_nodes += 1;
            let label = node
                .attrs
                .get("label")
                .and_then(|v| v.as_str())
                .filter(|label| !label.is_empty());
            return label.map(|label| PmNode {
                kind: "text".to_string(),
                attrs: BTreeMap::new(),
                content: Vec::new(),
                text: Some(format!("@{label}")),
                marks: Vec::new(),
            });
        }
    }
    if node.kind == "text" {
        if !node.attrs.is_empty() {
            repairs.repaired_attrs += 1;
        }
        if !node.content.is_empty() {
            repairs.dropped_nodes += node.content.len();
        }
        if node.text.is_none() {
            repairs.repaired_attrs += 1;
        }
        let marks = clean_marks(node, parent, schema, repairs);
        return Some(PmNode {
            kind: "text".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: Some(node.text.clone().unwrap_or_default()),
            marks,
        });
    }
    if node.text.is_some() {
        repairs.repaired_attrs += 1;
    }
    if !node.marks.is_empty() {
        repairs.dropped_marks += node.marks.len();
    }
    let mut repaired_map: BTreeMap<String, Cv> = BTreeMap::new();
    for attr_name in node.attrs.keys() {
        if !spec.attrs.contains_key(attr_name) {
            repairs.repaired_attrs += 1;
        }
    }
    for (attr_name, attr_spec) in &spec.attrs {
        match node.attrs.get(attr_name) {
            Some(value) => {
                let cv = Cv::from_value(value);
                match repair_attr(attr_spec, &cv, &repaired_map) {
                    Ok(repaired) => {
                        if repaired.repaired {
                            repairs.repaired_attrs += 1;
                        }
                        repaired_map.insert(attr_name.clone(), repaired.value);
                    }
                    Err(Drop) => {
                        repairs.dropped_nodes += 1;
                        return None;
                    }
                }
            }
            None => {
                // Non-nullable with a null default (`image.src`) can
                // never be filled: the node itself must be dropped.
                if !attr_spec.nullable && attr_spec.default.is_null() {
                    repairs.dropped_nodes += 1;
                    return None;
                }
                repaired_map.insert(attr_name.clone(), Cv::from_value(&attr_spec.default));
            }
        }
    }
    let mut content: Vec<PmNode> = Vec::new();
    for child in &node.content {
        let child_depth = if child.kind == "text" {
            depth
        } else {
            depth + 1
        };
        if let Some(clean) = sanitize_node(
            child,
            child_depth,
            Some(&node.kind),
            schema,
            allowed,
            repairs,
        ) {
            content.push(clean);
        }
    }
    if spec.is_leaf && !content.is_empty() {
        repairs.dropped_nodes += content.len();
        content.clear();
    }
    if spec.content.is_some()
        && let Some(allowed_children) = allowed.get(&node.kind)
    {
        let mut kept: Vec<PmNode> = Vec::new();
        for child in content {
            if allowed_children.contains(&child.kind) {
                kept.push(child);
            } else {
                repairs.dropped_nodes += 1;
            }
        }
        content = kept;
    }
    let attrs = repaired_map
        .into_iter()
        .map(|(k, v)| (k, v.to_value()))
        .collect();
    let mut out = PmNode {
        kind: node.kind.clone(),
        attrs,
        content,
        text: None,
        marks: Vec::new(),
    };
    if node.kind == "table" {
        repair_table_pm(
            &mut out,
            repairs,
            schema.limits.max_table_rows,
            schema.limits.max_table_cols as i64,
        );
    }
    if matches!(node.kind.as_str(), "paragraph" | "heading" | "codeBlock") {
        truncate_textblock(&mut out.content, schema.limits.max_textblock_bytes, repairs);
    }
    if node.kind == "doc" && out.content.is_empty() {
        out.content.push(empty_paragraph());
        repairs.inserted_empty_paragraphs += 1;
        return Some(out);
    }
    if let Some(expr_str) = &spec.content {
        let matches_now = |content: &[PmNode]| match content_expr::parse_content_expr(expr_str) {
            Ok(expr) => {
                let kinds: Vec<&str> = content.iter().map(|c| c.kind.as_str()).collect();
                content_expr::matches(schema, &expr, &kinds)
            }
            Err(()) => false,
        };
        if !matches_now(&out.content) {
            if matches!(node.kind.as_str(), "listItem" | "taskItem") {
                out.content.insert(0, empty_paragraph());
                repairs.inserted_empty_paragraphs += 1;
            }
            if !matches_now(&out.content) {
                repairs.dropped_nodes += 1;
                return None;
            }
        }
    }
    Some(out)
}

/// Sanitizes and normalizes an untrusted document so it passes `validate_doc`.
pub fn sanitize_pm(doc: &mut PmNode) -> Repairs {
    let Ok(schema) = load_schema() else {
        return Repairs::default();
    };
    let allowed = allowed_map_cached(schema);
    let mut repairs = Repairs::default();
    let result: PmNode = if doc.kind == "doc" {
        match sanitize_node(doc, 0, None, schema, allowed, &mut repairs) {
            Some(clean) => clean,
            None => PmNode {
                kind: "doc".to_string(),
                attrs: BTreeMap::new(),
                content: vec![empty_paragraph()],
                text: None,
                marks: Vec::new(),
            },
        }
    } else {
        let child = sanitize_node(doc, 1, Some("doc"), schema, allowed, &mut repairs);
        let mut children: Vec<PmNode> = Vec::new();
        match child {
            Some(clean)
                if allowed
                    .get("doc")
                    .is_some_and(|set| set.contains(&clean.kind)) =>
            {
                children.push(clean);
            }
            Some(_) => {
                repairs.dropped_nodes += 1;
                children.push(empty_paragraph());
                repairs.inserted_empty_paragraphs += 1;
            }
            None => {
                children.push(empty_paragraph());
                repairs.inserted_empty_paragraphs += 1;
            }
        }
        PmNode {
            kind: "doc".to_string(),
            attrs: BTreeMap::new(),
            content: children,
            text: None,
            marks: Vec::new(),
        }
    };
    let mut result = result;
    enforce_limits(&mut result.content, schema, &mut repairs);
    if result.content.is_empty() {
        result.content.push(empty_paragraph());
        repairs.inserted_empty_paragraphs += 1;
    }
    normalize_doc(&mut result);
    *doc = result;
    repairs
}

/// Sanitizes an untrusted fragment for insertion under `parent` at `depth`.
pub fn sanitize_fragment(parent: &str, depth: usize, nodes: &mut Vec<PmNode>) -> Repairs {
    let Ok(schema) = load_schema() else {
        return Repairs::default();
    };
    let mut repairs = Repairs::default();
    let Some(parent_spec) = schema.nodes.get(parent) else {
        repairs.dropped_nodes += nodes.len();
        nodes.clear();
        return repairs;
    };
    let allowed = allowed_map_cached(schema);
    let mut out: Vec<PmNode> = Vec::new();
    for node in std::mem::take(nodes) {
        if let Some(clean) =
            sanitize_node(&node, depth, Some(parent), schema, allowed, &mut repairs)
        {
            out.push(clean);
        }
    }
    match &parent_spec.content {
        Some(_) => {
            if let Some(allowed_children) = allowed.get(parent) {
                let mut kept: Vec<PmNode> = Vec::new();
                for child in out {
                    if allowed_children.contains(&child.kind) {
                        kept.push(child);
                    } else {
                        repairs.dropped_nodes += 1;
                    }
                }
                out = kept;
            }
        }
        None => {
            repairs.dropped_nodes += out.len();
            out.clear();
        }
    }
    if matches!(parent, "listItem" | "taskItem") {
        let needs_para = matches!(out.first(), Some(first) if first.kind != "paragraph");
        if needs_para {
            out.insert(0, empty_paragraph());
            repairs.inserted_empty_paragraphs += 1;
        }
    }
    enforce_limits(&mut out, schema, &mut repairs);
    for node in &mut out {
        normalize_doc(node);
    }
    *nodes = out;
    repairs
}

#[cfg(test)]
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use super::{enforce_limits, sanitize_pm};
    use crate::validate::validate_doc;
    use crate::{PmMark, PmNode, Repairs};
    use serde_json::Value;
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

    fn text_node(text: &str, marks: Vec<PmMark>) -> PmNode {
        PmNode {
            kind: "text".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: Some(text.to_string()),
            marks,
        }
    }

    fn doc(children: Vec<PmNode>) -> PmNode {
        node("doc", children)
    }

    #[test]
    fn external_image_huge_alt_is_truncated() {
        let mut image = node("image", Vec::new());
        image.attrs.insert(
            "src".to_string(),
            Value::String("https://example.com/big.png".to_string()),
        );
        image
            .attrs
            .insert("alt".to_string(), Value::String("a".repeat(70_000)));
        let mut doc = doc(vec![image]);
        let repairs = sanitize_pm(&mut doc);
        assert!(repairs.truncated_text >= 1, "repairs {repairs:?}");
        validate_doc(&doc).expect("sanitized doc must validate");
        assert!(crate::plain_text(&doc, usize::MAX).len() <= 65_536);
    }

    #[test]
    fn enforce_limits_counts_root_doc_node() {
        let hard_break = PmNode {
            kind: "hardBreak".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: None,
            marks: Vec::new(),
        };
        // 99,999 hardBreaks + the paragraph = 100,000 descendants; with
        // the root `doc` counted that is 100,001 nodes, over the cap.
        let mut children = vec![node("paragraph", vec![hard_break; 99_999])];
        let schema = crate::schema().expect("schema");
        let mut repairs = Repairs::default();
        enforce_limits(&mut children, schema, &mut repairs);
        assert_eq!(repairs.truncated_nodes, 100_000);
        assert!(children.is_empty());
    }

    #[test]
    fn link_mark_without_href_is_dropped() {
        let mut doc = doc(vec![node(
            "paragraph",
            vec![text_node(
                "hi",
                vec![PmMark {
                    kind: "link".to_string(),
                    attrs: BTreeMap::new(),
                }],
            )],
        )]);
        let repairs = sanitize_pm(&mut doc);
        assert_eq!(repairs.dropped_marks, 1);
        validate_doc(&doc).expect("sanitized doc must validate");
        assert_eq!(crate::plain_text(&doc, usize::MAX), "hi");
    }

    #[test]
    fn mention_without_id_becomes_label_text() {
        let mut mention = node("mention", Vec::new());
        mention
            .attrs
            .insert("label".to_string(), Value::String("Alice".to_string()));
        let mut doc = doc(vec![node("paragraph", vec![mention])]);
        sanitize_pm(&mut doc);
        validate_doc(&doc).expect("sanitized doc must validate");
        assert_eq!(crate::plain_text(&doc, usize::MAX), "@Alice");
    }

    #[test]
    fn mention_without_id_or_label_is_dropped() {
        let mention = node("mention", Vec::new());
        let mut doc = doc(vec![node(
            "paragraph",
            vec![mention, text_node("x", Vec::new())],
        )]);
        sanitize_pm(&mut doc);
        validate_doc(&doc).expect("sanitized doc must validate");
        assert_eq!(crate::plain_text(&doc, usize::MAX), "x");
    }

    #[test]
    fn image_without_src_is_dropped() {
        let mut image = node("image", Vec::new());
        image
            .attrs
            .insert("alt".to_string(), Value::String("x".to_string()));
        let mut doc = doc(vec![image]);
        let repairs = sanitize_pm(&mut doc);
        assert!(repairs.dropped_nodes >= 1, "repairs {repairs:?}");
        validate_doc(&doc).expect("sanitized doc must validate");
    }

    fn texts_of(node: &PmNode) -> Vec<&PmNode> {
        if node.kind == "text" {
            return vec![node];
        }
        node.content.iter().flat_map(texts_of).collect()
    }

    #[test]
    fn sanitized_output_has_no_empty_text_and_one_mark_per_kind() {
        let italic = PmMark {
            kind: "italic".to_string(),
            attrs: BTreeMap::new(),
        };
        let mut blank_image = node("image", Vec::new());
        blank_image
            .attrs
            .insert("src".to_string(), Value::String(String::new()));
        let mut doc = doc(vec![
            node(
                "paragraph",
                vec![
                    text_node("", Vec::new()),
                    text_node("x", vec![italic.clone(), italic.clone()]),
                ],
            ),
            blank_image,
        ]);
        let _ = sanitize_pm(&mut doc);
        let texts = texts_of(&doc);
        assert!(
            texts
                .iter()
                .all(|t| t.text.as_deref().is_some_and(|s| !s.is_empty())),
            "{texts:?}"
        );
        let x = texts
            .iter()
            .find(|t| t.text.as_deref() == Some("x"))
            .expect("text x is kept");
        let kinds: Vec<&str> = x.marks.iter().map(|m| m.kind.as_str()).collect();
        assert_eq!(kinds, vec!["italic"]);
        validate_doc(&doc).expect("sanitized doc must validate");
    }
}
