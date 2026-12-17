//! `Local` validation of neutral Yjs trees and the read-only `y_to_pm`
//! projection (plan Behaviour 9-10).

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::content_expr::{self, allowed_map_cached};
use crate::cv::{Cv, Drop, check_attr, repair_attr};
use crate::sanitize::{enforce_limits, truncate_textblock};
use crate::table_map::{map_width, repair_table_pm};
use crate::validate::normalize_doc;
use crate::{
    CodecError, PmMark, PmNode, Repairs, Schema, Strictness, Violation, ViolationKind, Violations,
    YAny, YNode, YRun, YStats, schema as load_schema,
};

fn push(violations: &mut Vec<Violation>, path: Vec<usize>, kind: ViolationKind) {
    if violations.len() < crate::MAX_VIOLATIONS {
        violations.push(Violation { path, kind });
    }
}

struct YFrame<'a> {
    node: &'a YNode,
    path: Vec<usize>,
    depth: usize,
    parent: Option<String>,
}

/// Projected ProseMirror `text` node count of one `YNode::Text`: one per
/// non-empty run (an all-empty text still projects to nothing, but counts
/// as one so budgets stay conservative).
fn y_text_node_count(runs: &[YRun]) -> usize {
    runs.iter()
        .filter(|run| !run.text.is_empty())
        .count()
        .max(1)
}

/// Computes node and top-level block counters for a Yjs root fragment.
pub fn y_stats(root_children: &[YNode]) -> YStats {
    let mut nodes = 0usize;
    let mut stack: Vec<&YNode> = root_children.iter().collect();
    while let Some(node) = stack.pop() {
        nodes += match node {
            YNode::Text { runs } => y_text_node_count(runs),
            _ => 1,
        };
        if let YNode::Element { children, .. } = node {
            stack.extend(children.iter());
        }
    }
    YStats {
        nodes,
        top_level_blocks: root_children.len(),
    }
}

fn run_y_walk(
    schema: &Schema,
    allowed: &HashMap<String, BTreeSet<String>>,
    roots: Vec<YFrame<'_>>,
    violations: &mut Vec<Violation>,
) -> usize {
    let mut count = 0usize;
    let mut stack: Vec<YFrame<'_>> = roots.into_iter().rev().collect();
    while let Some(frame) = stack.pop() {
        match frame.node {
            YNode::Embed => {
                count += 1;
                push(violations, frame.path.clone(), ViolationKind::EmbedInText);
            }
            YNode::Text { runs } => {
                count += y_text_node_count(runs);
                check_y_text(
                    schema,
                    allowed,
                    runs,
                    frame.parent.as_deref(),
                    &frame.path,
                    violations,
                );
            }
            YNode::Element {
                name,
                attrs,
                children,
            } => {
                count += 1;
                if !y_element_checks(schema, allowed, &frame, name, attrs, children, violations) {
                    continue;
                }
                for (idx, child) in children.iter().enumerate().rev() {
                    let mut path = frame.path.clone();
                    path.push(idx);
                    stack.push(YFrame {
                        node: child,
                        path,
                        depth: frame.depth + 1,
                        parent: Some(name.clone()),
                    });
                }
            }
        }
    }
    count
}

fn y_element_checks(
    schema: &Schema,
    allowed: &HashMap<String, BTreeSet<String>>,
    frame: &YFrame<'_>,
    name: &str,
    attrs: &BTreeMap<String, YAny>,
    children: &[YNode],
    violations: &mut Vec<Violation>,
) -> bool {
    if name == "text" || !schema.nodes.contains_key(name) {
        push(violations, frame.path.clone(), ViolationKind::UnknownNode);
        return false;
    }
    let Some(spec) = schema.nodes.get(name) else {
        push(violations, frame.path.clone(), ViolationKind::UnknownNode);
        return false;
    };
    if frame.depth > schema.limits.max_depth {
        push(violations, frame.path.clone(), ViolationKind::TooDeep);
        return false;
    }
    if let Some(parent) = &frame.parent {
        let ok = allowed.get(parent).is_some_and(|set| set.contains(name));
        // A known parent without a content expression (leaf) or an unknown
        // parent name cannot contain this element.
        let parent_known = schema.nodes.contains_key(parent);
        if parent_known && !ok {
            push(
                violations,
                frame.path.clone(),
                ViolationKind::ChildNotAllowed {
                    parent: parent.clone(),
                },
            );
        }
    }
    let siblings: BTreeMap<String, Cv> = attrs
        .iter()
        .map(|(k, v)| (k.clone(), Cv::from_yany(v)))
        .collect();
    for attr_name in attrs.keys() {
        if !spec.attrs.contains_key(attr_name) {
            push(
                violations,
                frame.path.clone(),
                ViolationKind::UnknownAttr {
                    attr: attr_name.clone(),
                },
            );
        }
    }
    for (attr_name, attr_spec) in &spec.attrs {
        match siblings.get(attr_name) {
            Some(value) => {
                if let Some(kind) =
                    check_attr(attr_spec, attr_name, value, &siblings, Strictness::Local)
                {
                    push(violations, frame.path.clone(), kind);
                }
            }
            None => {
                if !attr_spec.nullable && attr_spec.default.is_null() {
                    push(
                        violations,
                        frame.path.clone(),
                        ViolationKind::MissingAttr {
                            attr: attr_name.clone(),
                        },
                    );
                }
            }
        }
    }
    if matches!(name, "paragraph" | "heading" | "codeBlock") {
        let mut bytes = 0usize;
        for child in children {
            if let YNode::Text { runs } = child {
                bytes += runs.iter().map(|r| r.text.len()).sum::<usize>();
            }
        }
        if bytes > schema.limits.max_textblock_bytes_local {
            push(violations, frame.path.clone(), ViolationKind::TextTooLong);
        }
    }
    if name == "table" {
        check_y_table(schema, children, &frame.path, violations);
    }
    true
}

fn y_span(attrs: &BTreeMap<String, YAny>, name: &str) -> i64 {
    match attrs.get(name) {
        Some(value) => Cv::from_yany(value)
            .as_int_local()
            .unwrap_or(1)
            .clamp(1, 100_000),
        None => 1,
    }
}

fn check_y_table(
    schema: &Schema,
    children: &[YNode],
    path: &[usize],
    violations: &mut Vec<Violation>,
) {
    let mut rows: Vec<Vec<(i64, i64)>> = Vec::new();
    for child in children {
        if let YNode::Element {
            name,
            children: cells,
            ..
        } = child
        {
            if name != "tableRow" {
                continue;
            }
            let mut spans = Vec::new();
            for cell in cells {
                if let YNode::Element {
                    name: cell_name,
                    attrs,
                    ..
                } = cell
                    && matches!(cell_name.as_str(), "tableCell" | "tableHeader")
                {
                    spans.push((y_span(attrs, "colspan"), y_span(attrs, "rowspan")));
                }
            }
            rows.push(spans);
        }
    }
    if rows.len() > schema.limits.max_table_rows_local {
        push(violations, path.to_vec(), ViolationKind::TableTooLarge);
    }
    let cap = schema.limits.max_table_cols_local as i64;
    if map_width(&rows, cap) > cap {
        push(violations, path.to_vec(), ViolationKind::TableTooLarge);
    }
}

fn check_y_text(
    schema: &Schema,
    allowed: &HashMap<String, BTreeSet<String>>,
    runs: &[YRun],
    parent: Option<&str>,
    path: &[usize],
    violations: &mut Vec<Violation>,
) {
    if let Some(parent) = parent
        && schema.nodes.contains_key(parent)
    {
        let ok = allowed.get(parent).is_some_and(|set| set.contains("text"));
        if !ok {
            push(
                violations,
                path.to_vec(),
                ViolationKind::ChildNotAllowed {
                    parent: parent.to_string(),
                },
            );
        }
    }
    let in_code_block = parent == Some("codeBlock");
    let mut mark_not_allowed_sent = false;
    for run in runs {
        for (mark_name, value) in &run.format {
            if matches!(value, YAny::Null) {
                continue;
            }
            if mark_name == "ychange" || mark_name.contains("--") {
                push(violations, path.to_vec(), ViolationKind::ForbiddenFormatKey);
                continue;
            }
            if in_code_block {
                if !mark_not_allowed_sent {
                    mark_not_allowed_sent = true;
                    push(violations, path.to_vec(), ViolationKind::MarkNotAllowed);
                }
                continue;
            }
            let Some(mark_spec) = schema.marks.get(mark_name) else {
                push(violations, path.to_vec(), ViolationKind::UnknownMark);
                continue;
            };
            let YAny::Map(mark_attrs) = value else {
                push(
                    violations,
                    path.to_vec(),
                    ViolationKind::BadAttr {
                        attr: mark_name.clone(),
                    },
                );
                continue;
            };
            let siblings: BTreeMap<String, Cv> = mark_attrs
                .iter()
                .map(|(k, v)| (k.clone(), Cv::from_yany(v)))
                .collect();
            for attr_name in mark_attrs.keys() {
                if !mark_spec.attrs.contains_key(attr_name) {
                    push(
                        violations,
                        path.to_vec(),
                        ViolationKind::UnknownAttr {
                            attr: attr_name.clone(),
                        },
                    );
                }
            }
            for (attr_name, attr_spec) in &mark_spec.attrs {
                match siblings.get(attr_name) {
                    Some(attr_value) => {
                        if let Some(kind) = check_attr(
                            attr_spec,
                            attr_name,
                            attr_value,
                            &siblings,
                            Strictness::Local,
                        ) {
                            push(violations, path.to_vec(), kind);
                        }
                    }
                    None => {
                        if !attr_spec.nullable && attr_spec.default.is_null() {
                            push(
                                violations,
                                path.to_vec(),
                                ViolationKind::MissingAttr {
                                    attr: attr_name.clone(),
                                },
                            );
                        }
                    }
                }
            }
        }
    }
}

/// Document-level `Local` validation of root fragment children.
pub fn validate_y_fragment(root_children: &[YNode]) -> Result<YStats, Violations> {
    let schema = match load_schema() {
        Ok(s) => s,
        Err(_) => {
            return Err(Violations(vec![Violation {
                path: vec![],
                kind: ViolationKind::UnknownNode,
            }]));
        }
    };
    let allowed = allowed_map_cached(schema);
    let mut violations: Vec<Violation> = Vec::new();
    let roots: Vec<YFrame<'_>> = root_children
        .iter()
        .enumerate()
        .map(|(idx, node)| YFrame {
            node,
            path: vec![idx],
            depth: 1,
            parent: Some("doc".to_string()),
        })
        .collect();
    let count = run_y_walk(schema, allowed, roots, &mut violations);
    if count > schema.limits.max_nodes_local
        || root_children.len() > schema.limits.max_top_level_block_nodes_local
    {
        push(&mut violations, vec![], ViolationKind::TooManyNodes);
    }
    if violations.is_empty() {
        Ok(YStats {
            nodes: count,
            top_level_blocks: root_children.len(),
        })
    } else {
        Err(Violations(violations))
    }
}

/// Incremental `Local` validation of one Yjs subtree.
pub fn validate_y_element(
    el: &YNode,
    parent: Option<&str>,
    depth: usize,
) -> Result<(), Violations> {
    let schema = match load_schema() {
        Ok(s) => s,
        Err(_) => {
            return Err(Violations(vec![Violation {
                path: vec![],
                kind: ViolationKind::UnknownNode,
            }]));
        }
    };
    validate_y_element_with_allowed(el, parent, depth, allowed_map_cached(schema))
}

/// Incremental `Local` validation of one Yjs subtree against a caller-built allowed-child
/// map, for callers that validate many subtrees against one schema: building the map
/// once per check keeps the cost off every item.
pub fn validate_y_element_with_allowed(
    el: &YNode,
    parent: Option<&str>,
    depth: usize,
    allowed: &HashMap<String, BTreeSet<String>>,
) -> Result<(), Violations> {
    let schema = match load_schema() {
        Ok(s) => s,
        Err(_) => {
            return Err(Violations(vec![Violation {
                path: vec![],
                kind: ViolationKind::UnknownNode,
            }]));
        }
    };
    let mut violations: Vec<Violation> = Vec::new();
    let roots = vec![YFrame {
        node: el,
        path: vec![],
        depth,
        parent: parent.map(ToString::to_string),
    }];
    let count = run_y_walk(schema, allowed, roots, &mut violations);
    if count > schema.limits.max_nodes_local {
        push(&mut violations, vec![], ViolationKind::TooManyNodes);
    }
    if violations.is_empty() {
        Ok(())
    } else {
        Err(Violations(violations))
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

fn convert_runs(
    runs: &[YRun],
    parent: Option<&str>,
    schema: &Schema,
    repairs: &mut Repairs,
) -> Vec<PmNode> {
    let mut out: Vec<PmNode> = Vec::new();
    let in_code_block = parent == Some("codeBlock");
    for run in runs {
        if run.text.is_empty() {
            continue;
        }
        if in_code_block {
            for value in run.format.values() {
                if !matches!(value, YAny::Null) {
                    repairs.dropped_marks += 1;
                }
            }
            out.push(text_node(&run.text, Vec::new()));
            continue;
        }
        let mut marks: Vec<PmMark> = Vec::new();
        for (mark_name, value) in &run.format {
            if matches!(value, YAny::Null) {
                continue;
            }
            if mark_name == "ychange" || mark_name.contains("--") {
                repairs.dropped_marks += 1;
                continue;
            }
            let Some(mark_spec) = schema.marks.get(mark_name) else {
                repairs.dropped_marks += 1;
                continue;
            };
            let YAny::Map(mark_attrs) = value else {
                repairs.dropped_marks += 1;
                continue;
            };
            let mut repaired_map: BTreeMap<String, Cv> = BTreeMap::new();
            let mut drop_mark = false;
            for attr_name in mark_attrs.keys() {
                if !mark_spec.attrs.contains_key(attr_name) {
                    repairs.repaired_attrs += 1;
                }
            }
            for (attr_name, attr_spec) in &mark_spec.attrs {
                match mark_attrs.get(attr_name) {
                    Some(attr_value) => {
                        let cv = Cv::from_yany(attr_value);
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
                        // Non-nullable with a null default (`link.href`)
                        // can never be filled: drop the mark.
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
            let attrs: BTreeMap<String, serde_json::Value> = repaired_map
                .into_iter()
                .map(|(k, v)| (k, v.to_value()))
                .collect();
            marks.push(PmMark {
                kind: mark_name.clone(),
                attrs,
            });
        }
        if marks.iter().any(|mark| mark.kind == "code") && marks.len() > 1 {
            let dropped = marks.len() - 1;
            repairs.dropped_marks += dropped;
            marks.retain(|mark| mark.kind == "code");
        }
        out.push(text_node(&run.text, marks));
    }
    out
}

fn convert_y(
    node: &YNode,
    depth: usize,
    parent: Option<&str>,
    schema: &Schema,
    allowed: &HashMap<String, BTreeSet<String>>,
    repairs: &mut Repairs,
) -> Vec<PmNode> {
    match node {
        YNode::Embed => {
            repairs.dropped_nodes += 1;
            Vec::new()
        }
        YNode::Text { runs } => convert_runs(runs, parent, schema, repairs),
        YNode::Element {
            name,
            attrs,
            children,
        } => {
            if name == "text" || name == "doc" || !schema.nodes.contains_key(name) {
                repairs.dropped_nodes += 1;
                return Vec::new();
            }
            if depth > schema.limits.max_depth {
                repairs.dropped_nodes += 1;
                return Vec::new();
            }
            let Some(spec) = schema.nodes.get(name) else {
                repairs.dropped_nodes += 1;
                return Vec::new();
            };
            if spec.is_leaf && !children.is_empty() {
                repairs.dropped_nodes += 1;
                return Vec::new();
            }
            let mut repaired_map: BTreeMap<String, Cv> = BTreeMap::new();
            for attr_name in attrs.keys() {
                if !spec.attrs.contains_key(attr_name) {
                    repairs.repaired_attrs += 1;
                }
            }
            for (attr_name, attr_spec) in &spec.attrs {
                match attrs.get(attr_name) {
                    Some(attr_value) => {
                        let cv = Cv::from_yany(attr_value);
                        match repair_attr(attr_spec, &cv, &repaired_map) {
                            Ok(repaired) => {
                                if repaired.repaired {
                                    repairs.repaired_attrs += 1;
                                }
                                repaired_map.insert(attr_name.clone(), repaired.value);
                            }
                            Err(Drop) => {
                                repairs.dropped_nodes += 1;
                                return Vec::new();
                            }
                        }
                    }
                    None => {
                        // Non-nullable with a null default (`mention.id`,
                        // `image.src`) can never be filled: drop the node.
                        if !attr_spec.nullable && attr_spec.default.is_null() {
                            repairs.dropped_nodes += 1;
                            return Vec::new();
                        }
                        repaired_map.insert(attr_name.clone(), Cv::from_value(&attr_spec.default));
                    }
                }
            }
            let mut child_nodes: Vec<PmNode> = Vec::new();
            for child in children {
                child_nodes.extend(convert_y(
                    child,
                    depth + 1,
                    Some(name),
                    schema,
                    allowed,
                    repairs,
                ));
            }
            if matches!(name.as_str(), "paragraph" | "heading" | "codeBlock") {
                truncate_textblock(&mut child_nodes, schema.limits.max_textblock_bytes, repairs);
            }
            let pm_attrs: BTreeMap<String, serde_json::Value> = repaired_map
                .into_iter()
                .map(|(k, v)| (k, v.to_value()))
                .collect();
            let mut pm = PmNode {
                kind: name.clone(),
                attrs: pm_attrs,
                content: child_nodes,
                text: None,
                marks: Vec::new(),
            };
            if spec.content.is_some()
                && let Some(allowed_children) = allowed.get(name)
            {
                let mut kept: Vec<PmNode> = Vec::new();
                for child in std::mem::take(&mut pm.content) {
                    if allowed_children.contains(&child.kind) {
                        kept.push(child);
                    } else {
                        repairs.dropped_nodes += 1;
                    }
                }
                pm.content = kept;
            }
            if name == "table" {
                repair_table_pm(
                    &mut pm,
                    repairs,
                    schema.limits.max_table_rows,
                    schema.limits.max_table_cols as i64,
                );
            }
            if let Some(expr_str) = &spec.content {
                let sequence_ok = match content_expr::parse_content_expr(expr_str) {
                    Ok(expr) => {
                        let kinds: Vec<&str> = pm.content.iter().map(|c| c.kind.as_str()).collect();
                        content_expr::matches(schema, &expr, &kinds)
                    }
                    Err(()) => false,
                };
                if !sequence_ok {
                    repairs.dropped_nodes += 1;
                    return Vec::new();
                }
            }
            vec![pm]
        }
    }
}

/// Read-only projection from neutral Yjs root fragment children to a
/// validated, normalized `PmNode` document.
pub fn y_to_pm(root_children: &[YNode]) -> Result<(PmNode, Repairs), CodecError> {
    let schema = load_schema()?;
    let allowed = allowed_map_cached(schema);
    let mut repairs = Repairs::default();
    let mut children: Vec<PmNode> = Vec::new();
    for child in root_children {
        children.extend(convert_y(
            child,
            1,
            Some("doc"),
            schema,
            allowed,
            &mut repairs,
        ));
    }
    if let Some(doc_allowed) = allowed.get("doc") {
        let mut kept: Vec<PmNode> = Vec::new();
        for child in children {
            if doc_allowed.contains(&child.kind) {
                kept.push(child);
            } else {
                repairs.dropped_nodes += 1;
            }
        }
        children = kept;
    }
    enforce_limits(&mut children, schema, &mut repairs);
    if children.is_empty() {
        children.push(PmNode {
            kind: "paragraph".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: None,
            marks: Vec::new(),
        });
        repairs.inserted_empty_paragraphs += 1;
    }
    let mut doc = PmNode {
        kind: "doc".to_string(),
        attrs: BTreeMap::new(),
        content: children,
        text: None,
        marks: Vec::new(),
    };
    normalize_doc(&mut doc);
    Ok((doc, repairs))
}

#[cfg(test)]
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use super::{validate_y_element, validate_y_fragment, y_stats, y_to_pm};
    use crate::content_expr::{allowed_map_builds, reset_allowed_map_builds};
    use crate::validate::validate_doc;
    use crate::{ViolationKind, YAny, YNode, YRun};
    use std::collections::BTreeMap;

    fn paragraph(children: Vec<YNode>) -> YNode {
        YNode::Element {
            name: "paragraph".to_string(),
            attrs: BTreeMap::new(),
            children,
        }
    }

    #[test]
    fn validate_y_element_builds_the_allowed_map_at_most_once() {
        // The cache serves every call after the first on this thread: rebuilding per
        // call would read one build per validation here.
        reset_allowed_map_builds();
        let node = paragraph(vec![YNode::Text {
            runs: vec![YRun {
                text: "x".to_string(),
                format: BTreeMap::new(),
            }],
        }]);
        for _ in 0..100 {
            validate_y_element(&node, Some("doc"), 1).expect("valid paragraph");
        }
        assert!(
            allowed_map_builds() <= 1,
            "builds: {}",
            allowed_map_builds()
        );
    }

    #[test]
    fn text_runs_count_toward_node_budget() {
        let make_para = || {
            paragraph(vec![YNode::Text {
                runs: (0..131_072)
                    .map(|i| YRun {
                        text: if i % 2 == 0 { "a" } else { "b" }.to_string(),
                        format: BTreeMap::new(),
                    })
                    .collect(),
            }])
        };
        let nodes = vec![make_para(), make_para()];
        assert_eq!(y_stats(&nodes).nodes, 2 + 262_144);
        let err = validate_y_fragment(&nodes).unwrap_err();
        assert!(
            err.0.iter().any(|v| v.kind == ViolationKind::TooManyNodes),
            "expected TooManyNodes, got {err:?}"
        );
    }

    #[test]
    fn mention_without_id_is_dropped_in_projection() {
        let nodes = vec![paragraph(vec![YNode::Element {
            name: "mention".to_string(),
            attrs: BTreeMap::from([("label".to_string(), YAny::String("Alice".to_string()))]),
            children: Vec::new(),
        }])];
        let (pm, repairs) = y_to_pm(&nodes).expect("projection");
        assert_eq!(repairs.dropped_nodes, 1);
        validate_doc(&pm).expect("projected doc must validate");
        assert_eq!(crate::plain_text(&pm, usize::MAX), "");
    }

    #[test]
    fn link_mark_without_href_is_dropped_in_projection() {
        let nodes = vec![paragraph(vec![YNode::Text {
            runs: vec![YRun {
                text: "hi".to_string(),
                format: BTreeMap::from([("link".to_string(), YAny::Map(BTreeMap::new()))]),
            }],
        }])];
        let (pm, repairs) = y_to_pm(&nodes).expect("projection");
        assert_eq!(repairs.dropped_marks, 1);
        validate_doc(&pm).expect("projected doc must validate");
        assert_eq!(crate::plain_text(&pm, usize::MAX), "hi");
    }

    #[test]
    fn image_without_src_is_dropped_in_projection() {
        let nodes = vec![YNode::Element {
            name: "image".to_string(),
            attrs: BTreeMap::from([("alt".to_string(), YAny::String("x".to_string()))]),
            children: Vec::new(),
        }];
        let (pm, repairs) = y_to_pm(&nodes).expect("projection");
        assert_eq!(repairs.dropped_nodes, 1);
        validate_doc(&pm).expect("projected doc must validate");
    }

    #[test]
    fn projection_never_emits_empty_text_or_duplicate_marks() {
        let nodes = vec![paragraph(vec![YNode::Text {
            runs: vec![
                YRun {
                    text: String::new(),
                    format: BTreeMap::new(),
                },
                YRun {
                    text: "x".to_string(),
                    format: BTreeMap::from([
                        ("bold".to_string(), YAny::Map(BTreeMap::new())),
                        ("italic".to_string(), YAny::Map(BTreeMap::new())),
                    ]),
                },
            ],
        }])];
        let (pm, _repairs) = y_to_pm(&nodes).expect("projection");
        let texts: Vec<_> = pm
            .content
            .iter()
            .flat_map(|block| block.content.iter())
            .collect();
        assert!(
            texts
                .iter()
                .all(|t| t.text.as_deref().is_some_and(|s| !s.is_empty())),
            "{texts:?}"
        );
        for text in &texts {
            let kinds: Vec<&str> = text.marks.iter().map(|m| m.kind.as_str()).collect();
            let unique: std::collections::BTreeSet<&str> = kinds.iter().copied().collect();
            assert_eq!(unique.len(), kinds.len(), "duplicate marks in {kinds:?}");
        }
        validate_doc(&pm).expect("projected doc must validate");
    }
}
