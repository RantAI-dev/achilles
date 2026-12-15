//! `Full` ProseMirror validation and normalization.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde_json::Value;

use crate::content_expr::{self, ContentExpr};
use crate::cv::{Cv, check_attr};
use crate::table_map::{map_width, pm_int};
use crate::{
    PmNode, Schema, Strictness, Violation, ViolationKind, Violations, schema as load_schema,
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
    // Child membership and sequence for the fragment roots themselves.
    match &parent_spec.content {
        Some(_) => {
            let allowed = ctx.allowed.get(parent);
            let mut membership_failed = false;
            for (idx, node) in nodes.iter().enumerate() {
                let ok = allowed.is_some_and(|set| set.contains(&node.kind));
                if !ok {
                    push(
                        &mut violations,
                        vec![idx],
                        ViolationKind::ChildNotAllowed {
                            parent: parent.to_string(),
                        },
                    );
                    membership_failed = true;
                    break;
                }
            }
            if !membership_failed && let Some(expr) = ctx.exprs.get(parent) {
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
        }
        None => {
            if !nodes.is_empty() {
                push(
                    &mut violations,
                    vec![0],
                    ViolationKind::ChildNotAllowed {
                        parent: parent.to_string(),
                    },
                );
            }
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
    // Structural misuse of text/marks/content/attrs fields.
    if node.kind == "text" {
        if node.text.is_none() {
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
    // Attributes.
    let siblings: BTreeMap<String, Cv> = node
        .attrs
        .iter()
        .map(|(k, v)| (k.clone(), Cv::from_value(v)))
        .collect();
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
        let present = siblings.get(name);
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
        && row_idx as i64 + rowspan > total as i64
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
    true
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
        let siblings: BTreeMap<String, Cv> = mark
            .attrs
            .iter()
            .map(|(k, v)| (k.clone(), Cv::from_value(v)))
            .collect();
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
            match siblings.get(name) {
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
    if excluded {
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
    match &spec.content {
        Some(_) => {
            let allowed = ctx.allowed.get(&node.kind);
            let mut bad_child: Option<usize> = None;
            for (idx, child) in node.content.iter().enumerate() {
                let ok = allowed.is_some_and(|set| set.contains(&child.kind));
                if !ok {
                    bad_child = Some(idx);
                    break;
                }
            }
            if let Some(idx) = bad_child {
                let mut path = frame.path.clone();
                path.push(idx);
                push(
                    violations,
                    path,
                    ViolationKind::ChildNotAllowed {
                        parent: node.kind.clone(),
                    },
                );
                return;
            }
            if let Some(expr) = ctx.exprs.get(&node.kind) {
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
        None => {
            if !node.content.is_empty() {
                let mut path = frame.path.clone();
                path.push(0);
                push(
                    violations,
                    path,
                    ViolationKind::ChildNotAllowed {
                        parent: node.kind.clone(),
                    },
                );
            }
        }
    }
}

/// Fills schema defaults, forces `link.rel`, merges adjacent equal-mark
/// text nodes (dropping empty ones), and sorts marks by `markOrder`.
pub fn normalize_doc(doc: &mut PmNode) {
    let Ok(schema) = load_schema() else {
        return;
    };
    normalize_node(doc, schema, 0);
}

fn normalize_node(node: &mut PmNode, schema: &Schema, depth: usize) {
    if depth > 128 {
        return;
    }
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
        let order = &schema.mark_order;
        node.marks.sort_by_key(|mark| {
            order
                .iter()
                .position(|kind| kind == &mark.kind)
                .unwrap_or(usize::MAX)
        });
    }
    for child in &mut node.content {
        normalize_node(child, schema, depth + 1);
    }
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
