//! Size limits a card view and its stored payload must keep (docs/chat.md, PR3b "Shapes").
//!
//! A handler that breaks a limit is a bug, so the service maps a breach to `MessageError::Internal`
//! and writes nothing.

use serde_json::Value;

use crate::types::CardView;

/// Largest stored card payload, in bytes of its JSON text.
pub(crate) const MAX_CARD_PAYLOAD_BYTES: usize = 64 * 1024;

const MAX_TITLE_CHARS: usize = 200;
const MAX_TEXT_CHARS: usize = 2_000;
const MAX_STATUS_CHARS: usize = 40;
const MAX_FIELDS: usize = 20;
const MAX_FIELD_LABEL_CHARS: usize = 80;
const MAX_FIELD_VALUE_CHARS: usize = 200;
const MAX_ACTIONS: usize = 12;
const MAX_SELECTED_USERS: usize = 50;

/// Checks `view` against the `CardView` limits. The error names the first breach.
pub(crate) fn check_view_limits(view: &CardView) -> Result<(), String> {
    if !(1..=MAX_TITLE_CHARS).contains(&view.title.chars().count()) {
        return Err(format!("title must be 1 to {MAX_TITLE_CHARS} characters"));
    }
    if view
        .text
        .as_ref()
        .is_some_and(|text| text.chars().count() > MAX_TEXT_CHARS)
    {
        return Err(format!("text is over {MAX_TEXT_CHARS} characters"));
    }
    if view
        .status
        .as_ref()
        .is_some_and(|status| status.chars().count() > MAX_STATUS_CHARS)
    {
        return Err(format!("status is over {MAX_STATUS_CHARS} characters"));
    }
    if view.fields.len() > MAX_FIELDS {
        return Err(format!("more than {MAX_FIELDS} fields"));
    }
    for field in &view.fields {
        if field.label.chars().count() > MAX_FIELD_LABEL_CHARS {
            return Err(format!(
                "field label is over {MAX_FIELD_LABEL_CHARS} characters"
            ));
        }
        if field.value.chars().count() > MAX_FIELD_VALUE_CHARS {
            return Err(format!(
                "field value is over {MAX_FIELD_VALUE_CHARS} characters"
            ));
        }
    }
    if view.actions.len() > MAX_ACTIONS {
        return Err(format!("more than {MAX_ACTIONS} actions"));
    }
    for action in &view.actions {
        if action.selected_user_ids.len() > MAX_SELECTED_USERS {
            return Err(format!(
                "more than {MAX_SELECTED_USERS} selected users on an action"
            ));
        }
    }
    Ok(())
}

/// Cheap first pass over the card payload's compact JSON text. The database stores jsonb and
/// measures `octet_length(payload::text)`, which is longer; `check_payload_database_limit` applies
/// that measure inside the transaction, before the insert or update.
pub(crate) fn check_payload_size(payload: &Value) -> Result<(), String> {
    let text = serde_json::to_string(payload).map_err(|err| err.to_string())?;
    if text.len() > MAX_CARD_PAYLOAD_BYTES {
        return Err(format!(
            "card payload is over {MAX_CARD_PAYLOAD_BYTES} bytes"
        ));
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::types::{CardAction, CardActionStyle, CardField};

    fn view(title: &str) -> CardView {
        CardView {
            card_type: "chat.poll".to_owned(),
            title: title.to_owned(),
            text: None,
            status: None,
            fields: Vec::new(),
            actions: Vec::new(),
        }
    }

    #[test]
    fn title_length_is_counted_in_characters() {
        assert!(check_view_limits(&view(&"t".repeat(200))).is_ok());
        assert!(check_view_limits(&view(&"t".repeat(201))).is_err());
        assert!(check_view_limits(&view("")).is_err());
    }

    #[test]
    fn field_and_action_counts_are_capped() {
        let mut too_many_fields = view("Q");
        too_many_fields.fields = (0..21)
            .map(|i| CardField {
                label: format!("f{i}"),
                value: String::new(),
            })
            .collect();
        assert!(check_view_limits(&too_many_fields).is_err());

        let mut many_actions = view("Q");
        many_actions.actions = (0..13)
            .map(|i| CardAction {
                id: format!("a{i}"),
                label: String::new(),
                style: CardActionStyle::Default,
                value: None,
                is_disabled: false,
                allowed_user_ids: None,
                selected_user_ids: Vec::new(),
            })
            .collect();
        assert!(check_view_limits(&many_actions).is_err());
    }

    #[test]
    fn payload_over_64_kib_is_refused() {
        let small = serde_json::json!({ "v": 1, "text": "x".repeat(1_000) });
        assert!(check_payload_size(&small).is_ok());
        let large = serde_json::json!({ "v": 1, "text": "x".repeat(MAX_CARD_PAYLOAD_BYTES) });
        assert!(check_payload_size(&large).is_err());
    }
}
