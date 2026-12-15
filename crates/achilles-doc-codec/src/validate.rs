//! `Full` ProseMirror validation and normalization.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde_json::Value;

use crate::content_expr::{self, ContentExpr};
use crate::cv::{Cv, check_attr};
use crate::table_map::{map_width, pm_int};
use crate::{
    PmMark, PmNode, Schema, Strictness, Violation, ViolationKind, Violations, schema as load_schema,
};

struct Ctx<'a> {
    schema: &'a Schema,
    exprs: HashMap<String, ContentExpr>,
    allowed: HashMap<String, BTreeSet<String>>,
}

fn build_ctx(schema: &Schema) -> Ctx<'_> {
    let mut exprs = HashMap::new();
    let mut allowed = HashMap::new();
    for (kind, spec) in &schema.nodes {
        if let Some(expr) = &spec.content
            && let Ok(parsed) = content_expr::parse_content_expr(expr)
        {
            allowed.insert(
                kind.clone(),
                content_expr::allowed_child_kinds(schema, &parsed),
            );
            exprs.insert(kind.clone(), parsed);
        }
    }
    Ctx {
        schema,
        exprs,
        allowed,
    }
}

fn push(violations: &mut Vec<Violation>, path: Vec<usize>, kind: ViolationKind) {
    if violations.len() < crate::MAX_VIOLATIONS {
        violations.push(Violation { path, kind });
    }
}

struct Frame<'a> {
    node: &'a PmNode,
    path: Vec<usize>,
    depth: usize,
    parent: Option<String>,
    table_ctx: Option<(usize, usize)>,
    visited: bool,
}

pub fn validate_doc(doc: &PmNode) -> Result<(), Violations> {
    let schema = match load_schema() {
        Ok(s) => s,
        Err(_) => {
            return Err(Violations(vec![Violation {
                path: vec![],
                kind: ViolationKind::UnknownNode,
            }]));
        }
    };
    let ctx = build_ctx(schema);
    let mut violations: Vec<Violation> = Vec::new();
    if doc.kind != schema.top_node {
        push(
            &mut violations,
            vec![],
            ViolationKind::ContentMismatch {
                parent: "doc".to_string(),
            },
        );
    }
    if doc.kind == "doc" && doc.content.len() > schema.limits.max_top_level_block_nodes {
        push(&mut violations, vec![], ViolationKind::TooManyNodes);
    }
    let roots = vec![Frame {
        node: doc,
        path: vec![],
        depth: 0,
        parent: None,
        table_ctx: None,
        visited: false,
    }];
    let counter = &mut 0usize;
    let emitted = &mut false;
    run_walk(&ctx, roots, &mut violations, counter, emitted);
    finish(violations)
}

pub fn validate_fragment(parent: &str, depth: usize, nodes: &[PmNode]) -> Result<(), Violations> {
    let schema = match load_schema() {
        Ok(s) => s,
        Err(_) => {
            return Err(Violations(vec![Violation {
                path: vec![],
                kind: ViolationKind::UnknownNode,
            }]));
        }
    };
    let ctx = build_ctx(schema);
    let mut violations: Vec<Violation> = Vec::new();
    let Some(parent_spec) = schema.nodes.get(parent) else {
        push(&mut violations, vec![], ViolationKind::UnknownNode);
        return finish(violations);
    };
    if parent == "doc" && nodes.len() > schema.limits.max_top_level_block_nodes {
        push(&mut violations, vec![], ViolationKind::TooManyNodes);
    }
    let membership_failed = match &parent_spec.content {
        Some(_) => ctx.allowed.get(parent).is_some_and(|allowed| {
            nodes
                .iter()
                .any(|n| !ctx.schema.nodes.contains_key(&n.kind) || !allowed.contains(&n.kind))
        }),
        None => !nodes.is_empty(),
    };
    let roots: Vec<Frame<'_>> = nodes
        .iter()
        .enumerate()
        .map(|(idx, node)| Frame {
            node,
            path: vec![idx],
            depth,
            parent: Some(parent.to_string()),
            table_ctx: None,
            visited: false,
        })
        .collect();
    let counter = &mut 0usize;
    let emitted = &mut false;
    run_walk(&ctx, roots, &mut violations, counter, emitted);
    // Sequence for the fragment roots themselves (membership ran above).
    if parent_spec.content.is_some()
        && !membership_failed
        && let Some(expr) = ctx.exprs.get(parent)
    {
        let kinds: Vec<&str> = nodes.iter().map(|n| n.kind.as_str()).collect();
        if !content_expr::matches(schema, expr, &kinds) {
            push(
                &mut violations,
                vec![],
                ViolationKind::ContentMismatch {
                    parent: parent.to_string(),
                },
            );
        }
    }
    finish(violations)
}

fn finish(violations: Vec<Violation>) -> Result<(), Violations> {
    if violations.is_empty() {
        Ok(())
    } else {
        Err(Violations(violations))
    }
}

fn run_walk(
    ctx: &Ctx<'_>,
    roots: Vec<Frame<'_>>,
    violations: &mut Vec<Violation>,
    counter: &mut usize,
    too_many_emitted: &mut bool,
) {
    let mut stack: Vec<Frame<'_>> = roots.into_iter().rev().collect();
    while let Some(mut frame) = stack.pop() {
        if frame.visited {
            content_check(ctx, &frame, violations);
            continue;
        }
        *counter += 1;
        if *counter > ctx.schema.limits.max_nodes && !*too_many_emitted {
            *too_many_emitted = true;
            push(violations, vec![], ViolationKind::TooManyNodes);
        }
        let descend = self_checks(ctx, &frame, violations);
        frame.visited = true;
        let total_rows = frame.node.content.len();
        stack.push(frame);
        if descend {
            let frame = match stack.last_mut() {
                Some(f) => f,
                None => continue,
            };
            let node = frame.node;
            let depth = frame.depth;
            let kind = node.kind.clone();
            let path = frame.path.clone();
            let table_ctx = frame.table_ctx;
            for (idx, child) in node.content.iter().enumerate().rev() {
                let mut child_path = path.clone();
                child_path.push(idx);
                let child_table_ctx = if kind == "table" && child.kind == "tableRow" {
                    Some((idx, total_rows))
                } else if kind == "tableRow" {
                    table_ctx
                } else {
                    None
                };
                stack.push(Frame {
                    node: child,
                    path: child_path,
                    depth: if child.kind == "text" {
                        depth
                    } else {
                        depth + 1
                    },
                    parent: Some(kind.clone()),
                    table_ctx: child_table_ctx,
                    visited: false,
                });
            }
        }
    }
}

fn self_checks(ctx: &Ctx<'_>, frame: &Frame<'_>, violations: &mut Vec<Violation>) -> bool {
    let node = frame.node;
    let schema = ctx.schema;
    if frame.depth > schema.limits.max_depth && node.kind != "text" {
        push(violations, frame.path.clone(), ViolationKind::TooDeep);
        return false;
    }
    let Some(spec) = schema.nodes.get(&node.kind) else {
        push(violations, frame.path.clone(), ViolationKind::UnknownNode);
        return false;
    };
    // Preorder membership: emit `ChildNotAllowed` at this node's own
    // visit, strictly before its attrs/marks/descendants and after
    // earlier siblings' subtrees.
    if let Some(parent_kind) = &frame.parent
        && let Some(parent_spec) = schema.nodes.get(parent_kind)
    {
        let disallowed = match &parent_spec.content {
            Some(_) => ctx
                .allowed
                .get(parent_kind)
                .is_some_and(|allowed| !allowed.contains(&node.kind)),
            None => true,
        };
        if disallowed {
            push(
                violations,
                frame.path.clone(),
                ViolationKind::ChildNotAllowed {
                    parent: parent_kind.clone(),
                },
            );
        }
    }
    // Structural misuse of text/marks/content/attrs fields.
    if node.kind == "text" {
        // An empty text node is invalid: ProseMirror never emits one.
        if node.text.as_deref().is_none_or(str::is_empty) {
            push(
                violations,
                frame.path.clone(),
                ViolationKind::BadAttr {
                    attr: "text".to_string(),
                },
            );
        }
        if !node.attrs.is_empty() {
            push(
                violations,
                frame.path.clone(),
                ViolationKind::BadAttr {
                    attr: "attrs".to_string(),
                },
            );
        }
        if !node.content.is_empty() {
            push(
                violations,
                frame.path.clone(),
                ViolationKind::BadAttr {
                    attr: "content".to_string(),
                },
            );
        }
    } else {
        if node.text.is_some() {
            push(
                violations,
                frame.path.clone(),
                ViolationKind::BadAttr {
                    attr: "text".to_string(),
                },
            );
        }
        if !node.marks.is_empty() {
            push(
                violations,
                frame.path.clone(),
                ViolationKind::BadAttr {
                    attr: "marks".to_string(),
                },
            );
        }
    }
    // Attributes. Presence is judged on the attrs actually present;
    // cross-attr checks additionally see schema defaults for omitted
    // attrs (e.g. `colwidth` length vs default `colspan` 1).
    let present: BTreeMap<String, Cv> = node
        .attrs
        .iter()
        .map(|(k, v)| (k.clone(), Cv::from_value(v)))
        .collect();
    let mut siblings = present.clone();
    for (name, attr_spec) in &spec.attrs {
        siblings
            .entry(name.clone())
            .or_insert_with(|| Cv::from_value(&attr_spec.default));
    }
    for name in node.attrs.keys() {
        if !spec.attrs.contains_key(name) {
            push(
                violations,
                frame.path.clone(),
                ViolationKind::UnknownAttr { attr: name.clone() },
            );
        }
    }
    for (name, attr_spec) in &spec.attrs {
        let present = present.get(name);
        match present {
            Some(value) => {
                if let Some(kind) = check_attr(attr_spec, name, value, &siblings, Strictness::Full)
                {
                    push(violations, frame.path.clone(), kind);
                }
            }
            None => {
                if !attr_spec.nullable && attr_spec.default.is_null() {
                    push(
                        violations,
                        frame.path.clone(),
                        ViolationKind::MissingAttr { attr: name.clone() },
                    );
                }
            }
        }
    }
    // Table cell rowspan against the remaining rows of its table.
    if matches!(node.kind.as_str(), "tableCell" | "tableHeader")
        && let Some((row_idx, total)) = frame.table_ctx
        && let Some(rowspan) = pm_int(node, "rowspan")
        && rowspan >= 1
        && (row_idx as i64).saturating_add(rowspan) > total as i64
    {
        push(
            violations,
            frame.path.clone(),
            ViolationKind::BadAttr {
                attr: "rowspan".to_string(),
            },
        );
    }
    // Marks on text nodes.
    if node.kind == "text" {
        check_marks(ctx, frame, violations);
    }
    // Textblock byte limit.
    if matches!(node.kind.as_str(), "paragraph" | "heading" | "codeBlock") {
        let bytes: usize = node
            .content
            .iter()
            .filter(|c| c.kind == "text")
            .filter_map(|c| c.text.as_deref())
            .map(str::len)
            .sum();
        if bytes > schema.limits.max_textblock_bytes {
            push(violations, frame.path.clone(), ViolationKind::TextTooLong);
        }
    }
    // Table limits.
    if node.kind == "table" {
        if node.content.len() > schema.limits.max_table_rows {
            push(violations, frame.path.clone(), ViolationKind::TableTooLarge);
        }
        let cells_by_row: Vec<Vec<(i64, i64)>> = node
            .content
            .iter()
            .map(|row| {
                row.content
                    .iter()
                    .filter(|c| matches!(c.kind.as_str(), "tableCell" | "tableHeader"))
                    .map(|c| {
                        (
                            pm_int(c, "colspan").unwrap_or(1).clamp(1, 100_000),
                            pm_int(c, "rowspan").unwrap_or(1).clamp(1, 100_000),
                        )
                    })
                    .collect()
            })
            .collect();
        let cap = schema.limits.max_table_cols as i64;
        if map_width(&cells_by_row, cap) > cap {
            push(violations, frame.path.clone(), ViolationKind::TableTooLarge);
        }
    }
    // A text node is a leaf: its `content` was reported above and is never walked.
    node.kind != "text"
}

fn check_marks(ctx: &Ctx<'_>, frame: &Frame<'_>, violations: &mut Vec<Violation>) {
    let node = frame.node;
    let schema = ctx.schema;
    if frame.parent.as_deref() == Some("codeBlock") && !node.marks.is_empty() {
        push(
            violations,
            frame.path.clone(),
            ViolationKind::MarkNotAllowed,
        );
        return;
    }
    for mark in &node.marks {
        let Some(mark_spec) = schema.marks.get(&mark.kind) else {
            push(violations, frame.path.clone(), ViolationKind::UnknownMark);
            continue;
        };
        let present: BTreeMap<String, Cv> = mark
            .attrs
            .iter()
            .map(|(k, v)| (k.clone(), Cv::from_value(v)))
            .collect();
        let mut siblings = present.clone();
        for (name, attr_spec) in &mark_spec.attrs {
            siblings
                .entry(name.clone())
                .or_insert_with(|| Cv::from_value(&attr_spec.default));
        }
        for name in mark.attrs.keys() {
            if !mark_spec.attrs.contains_key(name) {
                push(
                    violations,
                    frame.path.clone(),
                    ViolationKind::UnknownAttr { attr: name.clone() },
                );
            }
        }
        for (name, attr_spec) in &mark_spec.attrs {
            match present.get(name) {
                Some(value) => {
                    if let Some(kind) =
                        check_attr(attr_spec, name, value, &siblings, Strictness::Full)
                    {
                        push(violations, frame.path.clone(), kind);
                    }
                }
                None => {
                    if !attr_spec.nullable && attr_spec.default.is_null() {
                        push(
                            violations,
                            frame.path.clone(),
                            ViolationKind::MissingAttr { attr: name.clone() },
                        );
                    }
                }
            }
        }
    }
    // Mark exclusions: `code` excludes `_` (every other mark) in the manifest.
    let mut excluded = false;
    for mark in &node.marks {
        if let Some(mark_spec) = schema.marks.get(&mark.kind) {
            match &mark_spec.excludes {
                Some(target) if target == "_" && node.marks.len() > 1 => excluded = true,
                Some(target) if node.marks.iter().any(|m| &m.kind == target) => {
                    excluded = true;
                }
                _ => {}
            }
        }
    }
    // ProseMirror keeps one mark per type on a node: `[italic, italic]` is invalid.
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    let duplicate = node
        .marks
        .iter()
        .any(|mark| !seen.insert(mark.kind.as_str()));
    if excluded || duplicate {
        push(violations, frame.path.clone(), ViolationKind::MarkExcluded);
    }
}

fn content_check(ctx: &Ctx<'_>, frame: &Frame<'_>, violations: &mut Vec<Violation>) {
    let node = frame.node;
    if node.kind == "text" {
        return;
    }
    let Some(spec) = ctx.schema.nodes.get(&node.kind) else {
        return;
    };
    // Child membership already ran preorder in `self_checks`; only the
    // sequence/cardinality match remains for this post-order pass.
    if spec.content.is_some()
        && let Some(expr) = ctx.exprs.get(&node.kind)
    {
        let kinds: Vec<&str> = node.content.iter().map(|c| c.kind.as_str()).collect();
        if !content_expr::matches(ctx.schema, expr, &kinds) {
            push(
                violations,
                frame.path.clone(),
                ViolationKind::ContentMismatch {
                    parent: node.kind.clone(),
                },
            );
        }
    }
}

/// Turns CRLF and lone CR into LF, the only line break a code block keeps.
pub(crate) fn normalize_code_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Fills schema defaults, forces `link.rel`, merges adjacent equal-mark
/// text nodes (dropping empty ones), and sorts marks by `markOrder`.
/// Iterative heap worklists: unvalidated manually-built trees can be
/// arbitrarily deep without overflowing the call stack.
pub fn normalize_doc(doc: &mut PmNode) {
    let Ok(schema) = load_schema() else {
        return;
    };
    fill_pass(doc, schema);
    merge_pass(doc);
}

fn fill_pass(root: &mut PmNode, schema: &Schema) {
    let mut stack: Vec<&mut PmNode> = vec![root];
    while let Some(node) = stack.pop() {
        apply_node_defaults(node, schema);
        stack.extend(node.content.iter_mut());
    }
}

fn merge_pass(root: &mut PmNode) {
    let mut stack: Vec<&mut PmNode> = vec![root];
    while let Some(node) = stack.pop() {
        merge_children(node);
        stack.extend(node.content.iter_mut());
    }
}

fn apply_node_defaults(node: &mut PmNode, schema: &Schema) {
    if let Some(spec) = schema.nodes.get(&node.kind) {
        let defaults: Vec<(String, Value)> = spec
            .attrs
            .iter()
            .map(|(name, attr)| (name.clone(), attr.default.clone()))
            .collect();
        let forces: Vec<(String, String)> = spec
            .attrs
            .iter()
            .filter_map(|(name, attr)| {
                attr.server_force
                    .as_ref()
                    .map(|forced| (name.clone(), forced.clone()))
            })
            .collect();
        for (name, default) in defaults {
            node.attrs.entry(name).or_insert(default);
        }
        for (name, forced) in forces {
            node.attrs.insert(name, Value::String(forced));
        }
    }
    if node.kind == "codeBlock" {
        for child in &mut node.content {
            if let Some(text) = child.text.as_mut() {
                *text = normalize_code_newlines(text);
            }
        }
    }
    if node.kind == "text" {
        for mark in &mut node.marks {
            if let Some(mark_spec) = schema.marks.get(&mark.kind) {
                let defaults: Vec<(String, Value)> = mark_spec
                    .attrs
                    .iter()
                    .map(|(name, attr)| (name.clone(), attr.default.clone()))
                    .collect();
                let forces: Vec<(String, String)> = mark_spec
                    .attrs
                    .iter()
                    .filter_map(|(name, attr)| {
                        attr.server_force
                            .as_ref()
                            .map(|forced| (name.clone(), forced.clone()))
                    })
                    .collect();
                for (name, default) in defaults {
                    mark.attrs.entry(name).or_insert(default);
                }
                for (name, forced) in forces {
                    mark.attrs.insert(name, Value::String(forced));
                }
            }
        }
        // One mark per kind: nested marks of one kind (`*a *b* c*`) keep the outermost.
        let mut unique: Vec<PmMark> = Vec::with_capacity(node.marks.len());
        for mark in std::mem::take(&mut node.marks) {
            if !unique.iter().any(|kept| kept.kind == mark.kind) {
                unique.push(mark);
            }
        }
        node.marks = unique;
        let order = &schema.mark_order;
        node.marks.sort_by_key(|mark| {
            order
                .iter()
                .position(|kind| kind == &mark.kind)
                .unwrap_or(usize::MAX)
        });
    }
}

fn merge_children(node: &mut PmNode) {
    if node.kind != "text" {
        let mut merged: Vec<PmNode> = Vec::with_capacity(node.content.len());
        for mut child in std::mem::take(&mut node.content) {
            if child.kind == "text" && child.text.as_deref() == Some("") {
                continue;
            }
            let should_merge = matches!(merged.last(), Some(prev)
                if prev.kind == "text"
                    && child.kind == "text"
                    && prev.marks == child.marks
                    && prev.text.is_some()
                    && child.text.is_some());
            if should_merge
                && let (Some(prev), Some(text)) = (
                    merged.last_mut().and_then(|prev| prev.text.as_mut()),
                    child.text.take(),
                )
            {
                prev.push_str(&text);
                continue;
            }
            merged.push(child);
        }
        node.content = merged;
    }
}

#[cfg(test)]
#[allow(
    clippy::panic,
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests"
)]
mod tests {
    use super::{normalize_doc, validate_doc, validate_fragment};
    use crate::{PmMark, PmNode, ViolationKind};
    use serde_json::Value;
    use std::collections::BTreeMap;

    fn para() -> PmNode {
        PmNode {
            kind: "paragraph".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: None,
            marks: Vec::new(),
        }
    }

    fn cell_with(rowspan: i64, extra: BTreeMap<String, Value>) -> PmNode {
        let mut attrs = BTreeMap::from([
            ("rowspan".to_string(), Value::from(rowspan)),
            ("align".to_string(), Value::Null),
        ]);
        attrs.extend(extra);
        PmNode {
            kind: "tableCell".to_string(),
            attrs,
            content: vec![para()],
            text: None,
            marks: Vec::new(),
        }
    }

    fn table_doc(rows: Vec<PmNode>) -> PmNode {
        PmNode {
            kind: "doc".to_string(),
            attrs: BTreeMap::new(),
            content: vec![PmNode {
                kind: "table".to_string(),
                attrs: BTreeMap::new(),
                content: rows,
                text: None,
                marks: Vec::new(),
            }],
            text: None,
            marks: Vec::new(),
        }
    }

    fn row(cells: Vec<PmNode>) -> PmNode {
        PmNode {
            kind: "tableRow".to_string(),
            attrs: BTreeMap::new(),
            content: cells,
            text: None,
            marks: Vec::new(),
        }
    }

    #[test]
    fn rowspan_i64_max_does_not_overflow() {
        let doc = table_doc(vec![
            row(vec![cell_with(1, BTreeMap::new())]),
            row(vec![cell_with(i64::MAX, BTreeMap::new())]),
        ]);
        let err = validate_doc(&doc).unwrap_err();
        assert!(
            err.0.iter().any(|v| v.kind
                == ViolationKind::BadAttr {
                    attr: "rowspan".to_string()
                }),
            "expected rowspan BadAttr, got {err:?}"
        );
    }

    #[test]
    fn colwidth_length_checked_against_default_colspan() {
        // `colspan` omitted: its schema default is 1, so a two-entry
        // `colwidth` must fail even before `normalize_doc` fills it in.
        let cell = cell_with(
            1,
            BTreeMap::from([(
                "colwidth".to_string(),
                Value::Array(vec![Value::from(100), Value::from(200)]),
            )]),
        );
        let doc = table_doc(vec![row(vec![cell])]);
        let err = validate_doc(&doc).unwrap_err();
        assert!(
            err.0.iter().any(|v| v.kind
                == ViolationKind::BadAttr {
                    attr: "colwidth".to_string()
                }),
            "expected colwidth BadAttr, got {err:?}"
        );
    }

    #[test]
    fn fragment_doc_parent_enforces_top_level_cap() {
        let nodes = vec![para(); 20_001];
        let err = validate_fragment("doc", 1, &nodes).unwrap_err();
        assert!(
            err.0.iter().any(|v| v.kind == ViolationKind::TooManyNodes),
            "expected TooManyNodes, got {err:?}"
        );
    }

    #[test]
    fn child_not_allowed_precedes_descendant_violations() {
        let bad_text = PmNode {
            kind: "text".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: Some("x".to_string()),
            marks: vec![PmMark {
                kind: "nopeMark".to_string(),
                attrs: BTreeMap::new(),
            }],
        };
        let table = PmNode {
            kind: "table".to_string(),
            attrs: BTreeMap::new(),
            content: vec![bad_text],
            text: None,
            marks: Vec::new(),
        };
        let mut paragraph = para();
        paragraph.content = vec![table];
        let doc = PmNode {
            kind: "doc".to_string(),
            attrs: BTreeMap::new(),
            content: vec![paragraph],
            text: None,
            marks: Vec::new(),
        };
        let err = validate_doc(&doc).unwrap_err();
        let first = err.0.first().expect("first violation");
        assert_eq!(first.path, vec![0, 0]);
        assert_eq!(
            first.kind,
            ViolationKind::ChildNotAllowed {
                parent: "paragraph".to_string()
            }
        );
        assert!(
            err.0.iter().any(|v| v.kind == ViolationKind::UnknownMark),
            "expected later UnknownMark, got {err:?}"
        );
    }

    #[test]
    fn normalize_deep_tree_applies_defaults_iteratively() {
        let link_mark = PmMark {
            kind: "link".to_string(),
            attrs: BTreeMap::from([(
                "href".to_string(),
                Value::String("https://example.com".to_string()),
            )]),
        };
        let mut inner = para();
        inner.content = vec![PmNode {
            kind: "text".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: Some("deep".to_string()),
            marks: vec![link_mark],
        }];
        for _ in 0..300 {
            inner = PmNode {
                kind: "blockquote".to_string(),
                attrs: BTreeMap::new(),
                content: vec![inner],
                text: None,
                marks: Vec::new(),
            };
        }
        let mut doc = PmNode {
            kind: "doc".to_string(),
            attrs: BTreeMap::new(),
            content: vec![inner],
            text: None,
            marks: Vec::new(),
        };
        normalize_doc(&mut doc);
        let mut node: &PmNode = &doc;
        while let Some(child) = node.content.first() {
            node = child;
            if node.kind == "text" {
                break;
            }
        }
        assert_eq!(node.kind, "text");
        let mark = node.marks.first().expect("link mark");
        assert_eq!(
            mark.attrs.get("rel"),
            Some(&Value::String("noopener noreferrer nofollow".to_string()))
        );
    }

    #[test]
    fn preorder_reports_earlier_sibling_descendant_before_later_sibling() {
        let mut p_bad_mark = para();
        p_bad_mark.content = vec![PmNode {
            kind: "text".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: Some("x".to_string()),
            marks: vec![PmMark {
                kind: "nopeMark".to_string(),
                attrs: BTreeMap::new(),
            }],
        }];
        let list_item = PmNode {
            kind: "listItem".to_string(),
            attrs: BTreeMap::new(),
            content: vec![p_bad_mark],
            text: None,
            marks: Vec::new(),
        };
        let doc = PmNode {
            kind: "doc".to_string(),
            attrs: BTreeMap::new(),
            content: vec![PmNode {
                kind: "bulletList".to_string(),
                attrs: BTreeMap::new(),
                content: vec![list_item, para()],
                text: None,
                marks: Vec::new(),
            }],
            text: None,
            marks: Vec::new(),
        };
        let errs = validate_doc(&doc).expect_err("must fail");
        assert_eq!(
            errs.0.first().map(|v| &v.kind),
            Some(&ViolationKind::UnknownMark)
        );
        assert_eq!(errs.0.first().map(|v| &v.path), Some(&vec![0, 0, 0, 0]));
        assert_eq!(
            errs.0.get(1).map(|v| &v.kind),
            Some(&ViolationKind::ChildNotAllowed {
                parent: "bulletList".to_string(),
            })
        );
        assert_eq!(errs.0.get(1).map(|v| &v.path), Some(&vec![0, 1]));
    }

    fn text_with_marks(text: &str, kinds: &[&str]) -> PmNode {
        PmNode {
            kind: "text".to_string(),
            attrs: BTreeMap::new(),
            content: Vec::new(),
            text: Some(text.to_string()),
            marks: kinds
                .iter()
                .map(|kind| PmMark {
                    kind: (*kind).to_string(),
                    attrs: BTreeMap::new(),
                })
                .collect(),
        }
    }

    fn doc_with_paragraph_child(child: PmNode) -> PmNode {
        let mut paragraph = para();
        paragraph.content = vec![child];
        PmNode {
            kind: "doc".to_string(),
            attrs: BTreeMap::new(),
            content: vec![paragraph],
            text: None,
            marks: Vec::new(),
        }
    }

    #[test]
    fn duplicate_mark_types_on_one_text_node_are_rejected() {
        for kinds in [["italic", "italic"], ["bold", "bold"]] {
            let doc = doc_with_paragraph_child(text_with_marks("x", &kinds));
            let err = validate_doc(&doc).expect_err("duplicate marks must fail");
            assert!(
                err.0.iter().any(|v| v.kind == ViolationKind::MarkExcluded),
                "{kinds:?}: {err:?}"
            );
        }
    }

    #[test]
    fn empty_text_node_is_rejected() {
        let child: PmNode =
            serde_json::from_str(r#"{"type":"text","text":""}"#).expect("json text node");
        let err = validate_doc(&doc_with_paragraph_child(child)).expect_err("empty text must fail");
        assert!(
            err.0.iter().any(|v| v.kind
                == ViolationKind::BadAttr {
                    attr: "text".to_string()
                }),
            "{err:?}"
        );
    }

    #[test]
    fn normalize_doc_keeps_one_mark_per_kind() {
        let mut doc = doc_with_paragraph_child(text_with_marks("x", &["italic", "italic", "bold"]));
        normalize_doc(&mut doc);
        let text = doc
            .content
            .first()
            .and_then(|p| p.content.first())
            .expect("text node");
        let mut kinds: Vec<&str> = text.marks.iter().map(|m| m.kind.as_str()).collect();
        kinds.sort_unstable();
        assert_eq!(kinds, vec!["bold", "italic"]);
        validate_doc(&doc).expect("normalized document validates");
    }

    #[test]
    fn normalize_doc_turns_code_block_carriage_returns_into_newlines() {
        let code = PmNode {
            kind: "codeBlock".to_string(),
            attrs: BTreeMap::new(),
            content: vec![text_with_marks("a\r\nb\rc", &[])],
            text: None,
            marks: Vec::new(),
        };
        let mut doc = PmNode {
            kind: "doc".to_string(),
            attrs: BTreeMap::new(),
            content: vec![code],
            text: None,
            marks: Vec::new(),
        };
        normalize_doc(&mut doc);
        let text = doc
            .content
            .first()
            .and_then(|block| block.content.first())
            .and_then(|t| t.text.as_deref());
        assert_eq!(text, Some("a\nb\nc"));
    }

    #[test]
    fn invalid_text_chain_is_rejected_without_descending() {
        let mut chain = text_with_marks("leaf", &[]);
        for _ in 0..20_000 {
            chain = PmNode {
                kind: "text".to_string(),
                attrs: BTreeMap::new(),
                content: vec![chain],
                text: Some("x".to_string()),
                marks: Vec::new(),
            };
        }
        let doc = doc_with_paragraph_child(chain);
        let started = std::time::Instant::now();
        let err = validate_doc(&doc).expect_err("text with content must fail");
        let elapsed = started.elapsed();
        assert!(
            err.0.iter().any(|v| v.kind
                == ViolationKind::BadAttr {
                    attr: "content".to_string()
                }),
            "{err:?}"
        );
        assert!(
            elapsed < std::time::Duration::from_millis(1_000),
            "validate_doc took {elapsed:?}"
        );
    }
}
