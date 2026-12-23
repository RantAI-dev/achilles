//! Bounds for the expression stored inside a personal saved view.
use serde_json::Value;

fn field(value: &Value) -> bool {
    let Some(name) = value.as_str() else {
        return false;
    };
    matches!(
        name,
        "text"
            | "key"
            | "title"
            | "description"
            | "project"
            | "product"
            | "feature"
            | "team"
            | "assignee"
            | "reporter"
            | "status"
            | "priority"
            | "type"
            | "label"
            | "parent"
            | "sprint"
            | "source"
            | "blocked"
            | "points"
            | "start"
            | "due"
            | "publish"
            | "created"
            | "updated"
    ) || name
        .strip_prefix("cf[")
        .and_then(|v| v.strip_suffix(']'))
        .is_some_and(|v| !v.trim().is_empty() && v.len() <= 160 && !v.contains(['[', ']']))
}

fn only(node: &Value, keys: &[&str]) -> bool {
    node.as_object()
        .is_some_and(|m| m.keys().all(|key| keys.contains(&key.as_str())))
}

fn node_valid(node: &Value, depth: u8, remaining: &mut usize) -> bool {
    if depth > 12 || *remaining == 0 {
        return false;
    }
    *remaining -= 1;
    match node["kind"].as_str() {
        Some("all" | "any") => {
            only(node, &["kind", "children", "not"])
                && node.get("not").is_none_or(Value::is_boolean)
                && node["children"].as_array().is_some_and(|children| {
                    (depth == 0 || !children.is_empty())
                        && children
                            .iter()
                            .all(|child| node_valid(child, depth + 1, remaining))
                })
        }
        Some("rule") if depth > 0 => {
            let Some(values) = node["values"].as_array() else {
                return false;
            };
            if !only(node, &["kind", "field", "op", "values"])
                || !field(&node["field"])
                || !values
                    .iter()
                    .all(|v| v.as_str().is_some_and(|s| s.len() <= 2048))
            {
                return false;
            }
            match node["op"].as_str() {
                Some("IS EMPTY" | "IS NOT EMPTY") => values.is_empty(),
                Some("IN" | "NOT IN") => (1..=500).contains(&values.len()),
                Some("=" | "!=" | "~" | "!~" | ">" | "<" | ">=" | "<=") => values.len() == 1,
                _ => false,
            }
        }
        _ => false,
    }
}

fn order_valid(value: &Value, grouped: bool) -> bool {
    let Some(keys) = value.as_array() else {
        return false;
    };
    let max = if grouped { 2 } else { 3 };
    keys.len() <= max
        && keys.iter().enumerate().all(|(index, key)| {
            field(&key["field"])
                && !keys.iter().take(index).any(|k| k["field"] == key["field"])
                && matches!(key["direction"].as_str(), Some("asc" | "desc"))
                && if grouped {
                    only(key, &["field", "direction", "bucket"])
                        && matches!(
                            key["bucket"].as_str(),
                            Some("value" | "day" | "week" | "month" | "relative")
                        )
                } else {
                    only(key, &["field", "direction"])
                }
        })
}

pub(super) fn valid(value: &Value) -> bool {
    let mut remaining = 200;
    only(value, &["where", "order", "groups"])
        && node_valid(&value["where"], 0, &mut remaining)
        && order_valid(&value["order"], false)
        && order_valid(&value["groups"], true)
        && value.to_string().len() <= 65536
}
