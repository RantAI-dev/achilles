//! The `docs.document` card a Doc created from a chat posts: the title, who created it and one
//! "Open document" action (docs/chat.md). The client opens the asset itself, so `act` changes
//! nothing.

use std::sync::Arc;

use achilles_auth::BoxFuture;
use achilles_core::error::FieldError;
use achilles_message::cards::{CardActionContext, CardActionInput, CardCreateContext};
use achilles_message::{
    CardAction, CardActionStyle, CardCreated, CardError, CardHandler, CardOutcome, CardRegistry,
    CardRegistryError, CardView,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub(crate) const DOC_CARD_TYPE: &str = "docs.document";

/// A card title holds 200 characters and an asset title 255.
const MAX_CARD_TITLE_CHARS: usize = 200;

/// Registers the card on the registry chat answers card actions from.
pub(crate) fn register_doc_card(registry: &mut CardRegistry) -> Result<(), CardRegistryError> {
    registry.register(Arc::new(DocCardHandler))
}

#[derive(Clone, Copy, Debug)]
struct DocCardHandler;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DocCardInput {
    pub asset_id: Uuid,
    pub title: String,
    pub creator_name: String,
}

fn card_title(title: &str) -> String {
    if title.chars().count() <= MAX_CARD_TITLE_CHARS {
        return title.to_owned();
    }
    let kept: String = title.chars().take(MAX_CARD_TITLE_CHARS - 1).collect();
    format!("{kept}…")
}

impl CardHandler for DocCardHandler {
    fn card_type(&self) -> &'static str {
        DOC_CARD_TYPE
    }

    fn create(&self, _ctx: &CardCreateContext, input: &Value) -> Result<CardCreated, CardError> {
        let parsed: DocCardInput = serde_json::from_value(input.clone()).map_err(|_| {
            CardError::Invalid(vec![FieldError {
                field: "/input".to_owned(),
                code: "invalid".to_owned(),
                message: "Invalid document card input.".to_owned(),
            }])
        })?;
        let normalized_input = serde_json::to_value(&parsed)
            .map_err(|err| CardError::Internal(format!("serialize document card input: {err}")))?;
        let value = json!({ "assetId": parsed.asset_id });
        let view = CardView {
            card_type: DOC_CARD_TYPE.to_owned(),
            title: card_title(&parsed.title),
            text: Some(format!(
                "{} created a document. Members of this chat in the same organization can edit it.",
                parsed.creator_name
            )),
            status: None,
            fields: Vec::new(),
            actions: vec![CardAction {
                id: "open".to_owned(),
                label: "Open document".to_owned(),
                style: CardActionStyle::Primary,
                value: Some(value.clone()),
                is_disabled: false,
                allowed_user_ids: None,
                selected_user_ids: Vec::new(),
            }],
        };
        Ok(CardCreated {
            normalized_input,
            state: value,
            view,
        })
    }

    fn act<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _ctx: &'a CardActionContext,
        _state: &'a Value,
        _action: &'a CardActionInput,
    ) -> BoxFuture<'a, Result<CardOutcome, CardError>> {
        Box::pin(async { Ok(CardOutcome::Unchanged) })
    }
}

#[cfg(test)]
mod tests {
    use super::card_title;

    #[test]
    fn a_long_title_is_cut_to_the_card_limit_with_an_ellipsis() {
        let fits = "é".repeat(200);
        assert_eq!(card_title(&fits), fits);
        assert_eq!(
            card_title(&"é".repeat(201)),
            format!("{}…", "é".repeat(199))
        );
    }
}
