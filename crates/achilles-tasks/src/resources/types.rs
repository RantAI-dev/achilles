//! Shared wire types for connected Work resources and projection endpoints.
use crate::{Result, invalid};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const ALLOWED_SOURCE_MODULES: &[&str] =
    &["workspace", "chat", "meetings", "calendar", "mail", "base"];
pub const ALLOWED_PART_TYPES: &[&str] = &[
    "action_item",
    "message",
    "thread",
    "block",
    "record",
    "field",
    "event",
    "attachment",
    "comment",
    "doc",
];

/// A fixed-enum, directed reference to a resource owned by another module (C06 ResourceRef).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceRef {
    pub source_module: String,
    pub resource_type: String,
    pub resource_id: String,
    pub part_type: Option<String>,
    pub part_id: Option<String>,
    pub revision_id: Option<String>,
}

fn clean_required(raw: &str, max: usize, field: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > max || trimmed.chars().any(char::is_control)
    {
        return Err(invalid(field));
    }
    Ok(trimmed.to_owned())
}

fn clean_optional(raw: Option<&str>, max: usize, field: &str) -> Result<Option<String>> {
    match raw.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Ok(Some(clean_required(value, max, field)?)),
        None => Ok(None),
    }
}

impl ResourceRef {
    /// Validates fixed enums and field bounds; returns the trimmed, canonical reference.
    pub fn validate(self, prefix: &str) -> Result<Self> {
        let source_module = self.source_module.trim().to_owned();
        if !ALLOWED_SOURCE_MODULES.contains(&source_module.as_str()) {
            return Err(invalid(&format!("{prefix}/sourceModule")));
        }
        let resource_type =
            clean_required(&self.resource_type, 60, &format!("{prefix}/resourceType"))?;
        if !resource_type
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
        {
            return Err(invalid(&format!("{prefix}/resourceType")));
        }
        let type_allowed = match source_module.as_str() {
            "workspace" => matches!(
                resource_type.as_str(),
                "document" | "base" | "file" | "sheet" | "slide" | "form"
            ),
            "chat" => matches!(
                resource_type.as_str(),
                "channel" | "conversation" | "message" | "thread"
            ),
            "meetings" => resource_type == "meeting",
            "calendar" => resource_type == "event",
            "mail" => matches!(resource_type.as_str(), "thread" | "message"),
            "base" => matches!(
                resource_type.as_str(),
                "base" | "table" | "record" | "field"
            ),
            _ => false,
        };
        if !type_allowed {
            return Err(invalid(&format!("{prefix}/resourceType")));
        }
        let mut resource_id =
            clean_required(&self.resource_id, 160, &format!("{prefix}/resourceId"))?;
        if matches!(
            source_module.as_str(),
            "workspace" | "chat" | "meetings" | "calendar"
        ) {
            resource_id = Uuid::parse_str(&resource_id)
                .map_err(|_| invalid(&format!("{prefix}/resourceId")))?
                .to_string();
        }
        let part_type =
            clean_optional(self.part_type.as_deref(), 60, &format!("{prefix}/partType"))?;
        let mut part_id =
            clean_optional(self.part_id.as_deref(), 160, &format!("{prefix}/partId"))?;
        if part_type.is_some() != part_id.is_some() {
            return Err(invalid(&format!("{prefix}/partType")));
        }
        if let Some(ref kind) = part_type
            && !ALLOWED_PART_TYPES.contains(&kind.as_str())
        {
            return Err(invalid(&format!("{prefix}/partType")));
        }
        if matches!(source_module.as_str(), "chat" | "meetings")
            && let Some(ref raw_part_id) = part_id
            && let Ok(parsed) = Uuid::parse_str(raw_part_id)
        {
            part_id = Some(parsed.to_string());
        }
        let revision_id = clean_optional(
            self.revision_id.as_deref(),
            120,
            &format!("{prefix}/revisionId"),
        )?;
        Ok(Self {
            source_module,
            resource_type,
            resource_id,
            part_type,
            part_id,
            revision_id,
        })
    }
}

/// Validates a calendar date `YYYY-MM-DD` for query and projection inputs.
pub fn validate_date(raw: &str, field: &str) -> Result<()> {
    crate::items::validate_date(raw, field)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "unit tests")]
mod tests {
    use super::*;

    fn valid_ref() -> ResourceRef {
        ResourceRef {
            source_module: "workspace".into(),
            resource_type: "document".into(),
            resource_id: Uuid::now_v7().to_string(),
            part_type: None,
            part_id: None,
            revision_id: None,
        }
    }

    #[test]
    fn resource_ref_rejects_unknown_module_and_mismatched_part() {
        let mut bad = valid_ref();
        bad.source_module = "url".into();
        assert!(bad.validate("/source").is_err());

        let mut bad = valid_ref();
        bad.part_type = Some("block".into());
        assert!(bad.validate("/source").is_err());

        let mut bad = valid_ref();
        bad.part_type = Some("block".into());
        bad.part_id = Some("x".into());
        bad.resource_id = "not-a-uuid".into();
        assert!(bad.validate("/source").is_err());
    }

    #[test]
    fn resource_ref_trims_and_validates_part_pair() {
        let id = Uuid::now_v7().to_string();
        let mut ok = valid_ref();
        ok.resource_id = format!("  {id}  ");
        ok.part_type = Some(" message ".into());
        ok.part_id = Some("  m-1  ".into());
        let normalized = ok.validate("/source").unwrap();
        assert_eq!(normalized.resource_id, id);
        assert_eq!(normalized.part_type.as_deref(), Some("message"));
        assert_eq!(normalized.part_id.as_deref(), Some("m-1"));
    }

    #[test]
    fn resource_ref_canonicalizes_uuid_case() {
        let id = Uuid::now_v7();
        let part = Uuid::now_v7();
        for (module, resource_type, part_type) in [
            ("chat", "channel", "message"),
            ("meetings", "meeting", "action_item"),
        ] {
            let input = ResourceRef {
                source_module: module.into(),
                resource_type: resource_type.into(),
                resource_id: id.to_string().to_uppercase(),
                part_type: Some(part_type.into()),
                part_id: Some(part.to_string().to_uppercase()),
                revision_id: None,
            };
            let normalized = input.validate("/source").unwrap();
            assert_eq!(normalized.resource_id, id.to_string());
            assert_eq!(
                normalized.part_id.as_deref(),
                Some(part.to_string().as_str())
            );
        }

        // Mail and base keep their partId text unchanged.
        let raw_part = part.to_string().to_uppercase();
        for (module, resource_type, part_type) in
            [("mail", "thread", "message"), ("base", "table", "record")]
        {
            let input = ResourceRef {
                source_module: module.into(),
                resource_type: resource_type.into(),
                resource_id: "ext-1".into(),
                part_type: Some(part_type.into()),
                part_id: Some(raw_part.clone()),
                revision_id: None,
            };
            let normalized = input.validate("/source").unwrap();
            assert_eq!(normalized.part_id.as_deref(), Some(raw_part.as_str()));
        }
    }
}
