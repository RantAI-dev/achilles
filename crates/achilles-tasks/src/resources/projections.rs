//! Read-only Work projections for Calendar markers and Base Work-items reports.
use crate::{
    Caller, Result, access, begin, catalog::ITEM_CONTRIBUTES_TO_PRODUCT_SQL, db, invalid,
    items::types::FocusFilter, parse_id, resources::types::validate_date,
};
use serde::Serialize;
use serde_json::{Map, Value};
use sqlx::{AssertSqlSafe, PgPool};
use std::collections::BTreeMap;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CalendarMarker {
    pub marker_kind: String,
    pub item_id: String,
    pub item_key: String,
    pub title: String,
    pub date_on: String,
    pub has_open_access: bool,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CalendarMarkerPage {
    pub data: Vec<CalendarMarker>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CalendarMarkersQuery {
    pub personal: bool,
    pub from_on: String,
    pub to_on: String,
    pub focus: Option<FocusFilter>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(sqlx::FromRow)]
struct MarkerItemRow {
    id: String,
    key: String,
    title: String,
    category: String,
    due_on: Option<String>,
    publish_on: Option<String>,
}

/// Projects active deadlines and publication dates for authorized visible items.
pub async fn calendar_markers(
    pool: &PgPool,
    caller: &Caller,
    query: CalendarMarkersQuery,
) -> Result<CalendarMarkerPage> {
    validate_date(&query.from_on, "fromOn")?;
    validate_date(&query.to_on, "toOn")?;
    if query.from_on > query.to_on {
        return Err(invalid("toOn"));
    }
    let limit = match query.limit.unwrap_or(50) {
        0 => return Err(invalid("limit")),
        value => value.min(100),
    };

    let mut tx = begin(pool, caller, false).await?;
    let mut product_id: Option<Uuid> = None;
    let mut project_id: Option<Uuid> = None;
    if let Some(focus) = &query.focus {
        match *focus {
            FocusFilter::Product(pid) => {
                crate::items::product_checked(&mut tx, caller, pid, true).await?;
                product_id = Some(pid);
            }
            FocusFilter::Project(pid) => {
                let _ = crate::items::project_key_checked(&mut tx, caller, pid, false).await?;
                project_id = Some(pid);
            }
        }
    }

    let item_read = access::item_read();
    let product_match = ITEM_CONTRIBUTES_TO_PRODUCT_SQL.replace("$2", "$7");
    let subscription = if query.personal {
        let product_read = access::PRODUCT_READ;
        let contributes = ITEM_CONTRIBUTES_TO_PRODUCT_SQL.replace("$2", "s.product_id");
        format!(
            "AND EXISTS (SELECT 1 FROM work_calendar_sources s
            WHERE s.org_id=$1 AND s.user_id=$2 AND (s.item_id=w.id OR s.project_id=w.project_id
            OR EXISTS (SELECT 1 FROM products p WHERE p.org_id=$1 AND p.id=s.product_id
                AND NOT p.is_archived AND {product_read} AND {contributes})))"
        )
    } else {
        String::new()
    };
    let sql = format!(
        "SELECT w.id::text AS id, w.key, w.title, w.category,
                to_char(w.due_on, 'YYYY-MM-DD') AS due_on,
                to_char(w.publish_on, 'YYYY-MM-DD') AS publish_on
         FROM tasks w
         LEFT JOIN task_projects tp ON tp.org_id = w.org_id AND tp.id = w.project_id
         WHERE w.org_id = $1 AND ($3::boolean IS NOT NULL) AND {item_read}
           AND NOT w.is_archived AND w.type_key <> 'epic'
           AND COALESCE(tp.state, 'active') <> 'archived'
           AND (
             (w.due_on IS NOT NULL AND w.due_on >= $5::text::date AND w.due_on <= $6::text::date)
             OR (w.publish_on IS NOT NULL AND w.publish_on >= $5::text::date AND w.publish_on <= $6::text::date)
           )
           AND ($7::uuid IS NULL OR {product_match})
           AND ($8::uuid IS NULL OR w.project_id = $8) {subscription}
         ORDER BY w.id ASC"
    );
    let rows: Vec<MarkerItemRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(&query.from_on)
        .bind(&query.to_on)
        .bind(product_id)
        .bind(project_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    drop(tx);

    let mut markers = Vec::new();
    for row in rows {
        if let Some(date) = row.due_on.as_deref()
            && date >= query.from_on.as_str()
            && date <= query.to_on.as_str()
            && !matches!(row.category.as_str(), "done" | "declined")
        {
            markers.push(CalendarMarker {
                marker_kind: "deadline".to_owned(),
                item_id: row.id.clone(),
                item_key: row.key.clone(),
                title: row.title.clone(),
                date_on: date.to_owned(),
                has_open_access: true,
            });
        }
        if let Some(date) = row.publish_on.as_deref()
            && date >= query.from_on.as_str()
            && date <= query.to_on.as_str()
        {
            markers.push(CalendarMarker {
                marker_kind: "publication".to_owned(),
                item_id: row.id.clone(),
                item_key: row.key.clone(),
                title: row.title.clone(),
                date_on: date.to_owned(),
                has_open_access: true,
            });
        }
    }
    markers.sort_by(|a, b| {
        (
            a.date_on.as_str(),
            a.marker_kind.as_str(),
            a.item_id.as_str(),
        )
            .cmp(&(
                b.date_on.as_str(),
                b.marker_kind.as_str(),
                b.item_id.as_str(),
            ))
    });

    let cursor_key = query
        .cursor
        .as_deref()
        .map(decode_marker_cursor)
        .transpose()?;
    if let Some(key) = &cursor_key {
        markers.retain(|marker| {
            (
                marker.date_on.as_str(),
                marker.marker_kind.as_str(),
                marker.item_id.as_str(),
            ) > (key.0.as_str(), key.1.as_str(), key.2.as_str())
        });
    }

    let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
    let has_more = markers.len() > page_len;
    if has_more {
        markers.truncate(page_len);
    }
    let next_cursor = if has_more {
        markers.last().map(|marker| {
            encode_marker_cursor(&marker.date_on, &marker.marker_kind, &marker.item_id)
        })
    } else {
        None
    };
    Ok(CalendarMarkerPage {
        data: markers,
        next_cursor,
    })
}

fn encode_marker_cursor(date_on: &str, marker_kind: &str, item_id: &str) -> String {
    hex::encode(format!("{date_on}\n{marker_kind}\n{item_id}").as_bytes())
}

fn decode_marker_cursor(raw: &str) -> Result<(String, String, String)> {
    let bytes = hex::decode(raw).map_err(|_| invalid("cursor"))?;
    let text = String::from_utf8(bytes).map_err(|_| invalid("cursor"))?;
    let parts: Vec<&str> = text.split('\n').collect();
    if parts.len() != 3 {
        return Err(invalid("cursor"));
    }
    let date_on = parts.first().ok_or_else(|| invalid("cursor"))?.to_string();
    let marker_kind = parts.get(1).ok_or_else(|| invalid("cursor"))?.to_string();
    let item_id = parts.get(2).ok_or_else(|| invalid("cursor"))?.to_string();
    validate_date(&date_on, "cursor")?;
    Ok((date_on, marker_kind, item_id))
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BaseProjectionPage {
    #[schema(value_type = Vec<Object>)]
    pub data: Vec<Value>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BaseWorkItemsQuery {
    pub focus: Option<FocusFilter>,
    pub fields: Vec<String>,
    pub group_by: Option<String>,
    pub search: Option<String>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

pub const BASE_FIELDS: &[&str] = &[
    "id",
    "key",
    "title",
    "status",
    "category",
    "type",
    "typeKey",
    "assigneeId",
    "assignee",
    "teamId",
    "team",
    "projectId",
    "project",
    "priority",
    "startOn",
    "dueOn",
    "publishOn",
    "isBlocked",
    "labels",
];

pub fn parse_base_fields(raw: Option<&str>) -> Result<Vec<String>> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(vec![
            "id".to_owned(),
            "key".to_owned(),
            "title".to_owned(),
            "status".to_owned(),
            "type".to_owned(),
            "assigneeId".to_owned(),
            "teamId".to_owned(),
            "projectId".to_owned(),
            "priority".to_owned(),
            "dueOn".to_owned(),
        ]);
    };
    let mut fields = Vec::new();
    for part in raw.split(',') {
        let name = part.trim();
        if !BASE_FIELDS.contains(&name) {
            return Err(invalid("fields"));
        }
        if !fields.iter().any(|existing: &String| existing == name) {
            fields.push(name.to_owned());
        }
    }
    if fields.is_empty() {
        return Err(invalid("fields"));
    }
    Ok(fields)
}

pub fn validate_base_group_by(raw: Option<&str>) -> Result<Option<String>> {
    match raw.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(None),
        Some(value)
            if matches!(
                value,
                "status" | "team" | "project" | "assignee" | "type" | "priority"
            ) =>
        {
            Ok(Some(value.to_owned()))
        }
        Some(_) => Err(invalid("groupBy")),
    }
}

#[derive(sqlx::FromRow)]
struct BaseItemRow {
    id: String,
    key: String,
    title: String,
    category: String,
    type_key: String,
    priority: String,
    assignee_id: Option<String>,
    team_id: Option<String>,
    project_id: Option<String>,
    start_on: Option<String>,
    due_on: Option<String>,
    publish_on: Option<String>,
    is_blocked: bool,
    labels: Vec<String>,
    team_name: Option<String>,
    project_name: Option<String>,
}

fn escape_like(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Aggregates or lists authorized live Work data for Base after ACL filtering.
pub async fn base_work_items(
    pool: &PgPool,
    caller: &Caller,
    query: BaseWorkItemsQuery,
) -> Result<BaseProjectionPage> {
    let limit = match query.limit.unwrap_or(50) {
        0 => return Err(invalid("limit")),
        value => value.min(100),
    };
    let search = match query
        .search
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => {
            if value.chars().count() > 200 || value.chars().any(char::is_control) {
                return Err(invalid("query"));
            }
            Some(format!("%{}%", escape_like(value)))
        }
        None => None,
    };
    let group_by = validate_base_group_by(query.group_by.as_deref())?;

    let mut tx = begin(pool, caller, false).await?;
    let mut product_id: Option<Uuid> = None;
    let mut project_id: Option<Uuid> = None;
    if let Some(focus) = &query.focus {
        match *focus {
            FocusFilter::Product(pid) => {
                crate::items::product_checked(&mut tx, caller, pid, true).await?;
                product_id = Some(pid);
            }
            FocusFilter::Project(pid) => {
                let _ = crate::items::project_key_checked(&mut tx, caller, pid, false).await?;
                project_id = Some(pid);
            }
        }
    }

    let item_read = access::item_read();
    let active_blocker = crate::items::ACTIVE_BLOCKER;
    let product_match = ITEM_CONTRIBUTES_TO_PRODUCT_SQL.replace("$2", "$6");
    let sql = format!(
        "SELECT w.id::text AS id, w.key, w.title, w.category, w.type_key, w.priority,
                w.assignee_id::text AS assignee_id, w.team_id::text AS team_id,
                w.project_id::text AS project_id,
                to_char(w.start_on, 'YYYY-MM-DD') AS start_on,
                to_char(w.due_on, 'YYYY-MM-DD') AS due_on,
                to_char(w.publish_on, 'YYYY-MM-DD') AS publish_on,
                {active_blocker} AS is_blocked,
                w.labels, t.name AS team_name, p.name AS project_name
         FROM tasks w
         LEFT JOIN task_projects p ON p.org_id = w.org_id AND p.id = w.project_id
         LEFT JOIN teams t ON t.org_id = w.org_id AND t.id = w.team_id
         WHERE w.org_id = $1 AND ($3::boolean IS NOT NULL) AND {item_read}
           AND NOT w.is_archived AND w.type_key <> 'epic'
           AND COALESCE(p.state, 'active') <> 'archived'
           AND ($5::text IS NULL OR w.title ILIKE $5 ESCAPE '\\' OR w.key ILIKE $5 ESCAPE '\\')
           AND ($6::uuid IS NULL OR {product_match})
           AND ($7::uuid IS NULL OR w.project_id = $7)
         ORDER BY w.id ASC"
    );
    let rows: Vec<BaseItemRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(search.as_deref())
        .bind(product_id)
        .bind(project_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    tx.commit().await.map_err(db)?;

    if let Some(group) = group_by {
        let mut counts: BTreeMap<Option<String>, i64> = BTreeMap::new();
        for row in &rows {
            let key = match group.as_str() {
                "team" => Some(
                    row.team_name
                        .clone()
                        .unwrap_or_else(|| "No team".to_owned()),
                ),
                "project" => Some(
                    row.project_name
                        .clone()
                        .unwrap_or_else(|| "No project".to_owned()),
                ),
                "status" => Some(row.category.clone()),
                "type" => Some(row.type_key.clone()),
                "priority" => Some(row.priority.clone()),
                "assignee" => row.assignee_id.clone(),
                _ => Some("No group".to_owned()),
            };
            let entry = counts.entry(key).or_insert(0);
            *entry += 1;
        }
        let mut groups: Vec<(Option<String>, i64)> = counts.into_iter().collect();
        groups.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

        let cursor_index = match query.cursor.as_deref() {
            None => None,
            Some(raw) => {
                let target = decode_group_cursor(raw)?;
                let index = groups
                    .iter()
                    .position(|(candidate, _)| candidate == &target)
                    .ok_or_else(|| invalid("cursor"))?;
                Some(index)
            }
        };
        let start = cursor_index.map_or(0, |index| index + 1);
        let remaining = groups.into_iter().skip(start);
        let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
        let mut page: Vec<(Option<String>, i64)> = remaining.take(page_len + 1).collect();
        let has_more = page.len() > page_len;
        if has_more {
            page.truncate(page_len);
        }
        let next_cursor = if has_more {
            page.last()
                .map(|(key, _)| encode_group_cursor(key.as_deref()))
        } else {
            None
        };
        let data = page
            .into_iter()
            .map(|(key, count)| {
                let mut map = Map::new();
                let field = match group.as_str() {
                    "team" => "team",
                    "project" => "project",
                    "status" => "status",
                    "type" => "type",
                    "priority" => "priority",
                    "assignee" => "assigneeId",
                    _ => "group",
                };
                map.insert(field.to_owned(), key.map_or(Value::Null, Value::String));
                map.insert("count".to_owned(), Value::from(count));
                Value::Object(map)
            })
            .collect();
        return Ok(BaseProjectionPage { data, next_cursor });
    }

    let cursor = query
        .cursor
        .as_deref()
        .map(|raw| parse_id(raw, "cursor"))
        .transpose()?;
    let mut filtered: Vec<&BaseItemRow> = rows
        .iter()
        .filter(|row| cursor.is_none_or(|last| Uuid::parse_str(&row.id).is_ok_and(|id| id > last)))
        .collect();
    let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
    let has_more = filtered.len() > page_len;
    if has_more {
        filtered.truncate(page_len);
    }
    let next_cursor = if has_more {
        filtered.last().map(|row| row.id.clone())
    } else {
        None
    };
    let data = filtered
        .into_iter()
        .map(|row| Value::Object(projection_row(row, &query.fields)))
        .collect();
    Ok(BaseProjectionPage { data, next_cursor })
}

fn projection_row(row: &BaseItemRow, fields: &[String]) -> Map<String, Value> {
    let mut map = Map::new();
    for field in fields {
        let value = match field.as_str() {
            "id" => Value::String(row.id.clone()),
            "key" => Value::String(row.key.clone()),
            "title" => Value::String(row.title.clone()),
            "status" | "category" => Value::String(row.category.clone()),
            "type" | "typeKey" => Value::String(row.type_key.clone()),
            "assigneeId" | "assignee" => row.assignee_id.clone().map_or(Value::Null, Value::String),
            "teamId" => row.team_id.clone().map_or(Value::Null, Value::String),
            "team" => Value::String(
                row.team_name
                    .clone()
                    .unwrap_or_else(|| "No team".to_owned()),
            ),
            "projectId" => row.project_id.clone().map_or(Value::Null, Value::String),
            "project" => Value::String(
                row.project_name
                    .clone()
                    .unwrap_or_else(|| "No project".to_owned()),
            ),
            "priority" => Value::String(row.priority.clone()),
            "startOn" => row.start_on.clone().map_or(Value::Null, Value::String),
            "dueOn" => row.due_on.clone().map_or(Value::Null, Value::String),
            "publishOn" => row.publish_on.clone().map_or(Value::Null, Value::String),
            "isBlocked" => Value::Bool(row.is_blocked),
            "labels" => Value::Array(row.labels.iter().cloned().map(Value::String).collect()),
            _ => continue,
        };
        let key = match field.as_str() {
            "category" => "status",
            "typeKey" => "type",
            "assignee" => "assigneeId",
            _ => field.as_str(),
        };
        map.insert(key.to_owned(), value);
    }
    map
}

fn encode_group_cursor(key: Option<&str>) -> String {
    match key {
        None => hex::encode(b"0"),
        Some(value) => {
            let mut raw = Vec::with_capacity(1 + value.len());
            raw.push(b'1');
            raw.extend_from_slice(value.as_bytes());
            hex::encode(raw)
        }
    }
}

fn decode_group_cursor(raw: &str) -> Result<Option<String>> {
    let bytes = hex::decode(raw).map_err(|_| invalid("cursor"))?;
    let (tag, rest) = bytes.split_first().ok_or_else(|| invalid("cursor"))?;
    match tag {
        b'0' if rest.is_empty() => Ok(None),
        b'1' => String::from_utf8(rest.to_vec())
            .map(Some)
            .map_err(|_| invalid("cursor")),
        _ => Err(invalid("cursor")),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "unit tests")]
mod tests {
    use super::*;

    #[test]
    fn base_fields_validate_and_default() {
        let default = parse_base_fields(None).unwrap();
        assert!(default.contains(&"id".to_owned()));
        assert_eq!(
            parse_base_fields(Some("id, title,dueOn")).unwrap(),
            vec!["id", "title", "dueOn"]
        );
        assert!(parse_base_fields(Some("password")).is_err());
        assert!(validate_base_group_by(Some("team")).unwrap().is_some());
        assert!(validate_base_group_by(Some("secret")).is_err());
    }

    #[test]
    fn group_cursor_encodes_unassigned_as_non_empty() {
        let none_cursor = encode_group_cursor(None);
        assert!(!none_cursor.is_empty());
        assert_eq!(decode_group_cursor(&none_cursor).unwrap(), None);

        let some_cursor = encode_group_cursor(Some("user-1"));
        assert!(!some_cursor.is_empty());
        assert_eq!(
            decode_group_cursor(&some_cursor).unwrap(),
            Some("user-1".to_owned())
        );
        assert!(decode_group_cursor("").is_err());
    }

    #[test]
    fn marker_cursor_round_trips() {
        let encoded = encode_marker_cursor("2026-12-11", "deadline", "item-1");
        let decoded = decode_marker_cursor(&encoded).unwrap();
        assert_eq!(decoded.0, "2026-12-11");
        assert_eq!(decoded.1, "deadline");
        assert_eq!(decoded.2, "item-1");
    }
}
