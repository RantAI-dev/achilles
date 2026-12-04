//! `chat.poll`: a question with 2 to 10 options (docs/chat.md, PR3b "`chat.poll`").
//!
//! Option `i` has the id `o<i>`. Any member votes once and may move the vote. The author closes
//! the poll. Votes live in `chat_poll_votes`, one row per voter.

use achilles_auth::BoxFuture;
use achilles_core::error::FieldError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::{
    CardActionContext, CardActionInput, CardCreateContext, CardCreated, CardError, CardHandler,
    CardOutcome, CardRender,
};
use crate::types::{CardAction, CardActionStyle, CardField, CardView};

const CARD_TYPE: &str = "chat.poll";
const MAX_QUESTION_CHARS: usize = 200;
const MIN_OPTIONS: usize = 2;
const MAX_OPTIONS: usize = 10;
const MAX_OPTION_CHARS: usize = 80;
/// The first voters, by user id, that an option's action lists in `selectedUserIds`.
const VOTERS_SHOWN: i64 = 50;

/// Handler for the built-in `chat.poll` card type.
pub(crate) struct PollCardHandler;

/// The stored `state` of a poll. The view is rebuilt from it and from `chat_poll_votes`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct PollState {
    question: String,
    options: Vec<String>,
    closed: bool,
}

impl CardHandler for PollCardHandler {
    fn card_type(&self) -> &'static str {
        CARD_TYPE
    }

    fn is_client_creatable(&self) -> bool {
        true
    }

    fn create(&self, ctx: &CardCreateContext, input: &Value) -> Result<CardCreated, CardError> {
        let (question, options) = parse_input(input)?;
        let normalized_input = serde_json::json!({ "question": question, "options": options });
        let state = PollState {
            question,
            options,
            closed: false,
        };
        let counts = vec![0; state.options.len()];
        let voters = vec![Vec::new(); state.options.len()];
        let view = build_view(&state, &counts, &voters, ctx.author_id);
        Ok(CardCreated {
            normalized_input,
            state: state_value(&state)?,
            view,
        })
    }

    fn act<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        ctx: &'a CardActionContext,
        state: &'a Value,
        action: &'a CardActionInput,
    ) -> BoxFuture<'a, Result<CardOutcome, CardError>> {
        Box::pin(async move {
            let poll: PollState = serde_json::from_value(state.clone())
                .map_err(|err| CardError::Internal(format!("poll state: {err}")))?;
            match action.action_id.as_str() {
                "vote" => vote(conn, ctx, poll, action.value.as_ref()).await,
                "close" => close(conn, ctx, poll).await,
                _ => Err(CardError::Conflict("This action does not exist on a poll.")),
            }
        })
    }
}

/// Moves or casts the caller's vote. The same option again changes nothing.
async fn vote(
    conn: &mut PgConnection,
    ctx: &CardActionContext,
    poll: PollState,
    value: Option<&Value>,
) -> Result<CardOutcome, CardError> {
    let option_id = parse_option_id(value, poll.options.len())?;
    if poll.closed {
        return Err(CardError::Conflict("This poll is closed."));
    }

    let current: Option<String> = sqlx::query_scalar(
        "SELECT option_id FROM chat_poll_votes WHERE message_id = $1 AND voter_id = $2",
    )
    .bind(ctx.message_id)
    .bind(ctx.actor_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| CardError::Internal(err.to_string()))?;
    if current.as_deref() == Some(option_id.as_str()) {
        return Ok(CardOutcome::Unchanged);
    }

    sqlx::query(
        "INSERT INTO chat_poll_votes \
         (message_id, conversation_id, voter_org_id, voter_id, option_id) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (message_id, voter_id) \
         DO UPDATE SET option_id = EXCLUDED.option_id, updated_at = clock_timestamp()",
    )
    .bind(ctx.message_id)
    .bind(ctx.conversation_id)
    .bind(ctx.actor_org_id)
    .bind(ctx.actor_id)
    .bind(&option_id)
    .execute(&mut *conn)
    .await
    .map_err(|err| CardError::Internal(err.to_string()))?;

    Ok(CardOutcome::Changed(render(conn, ctx, poll).await?))
}

/// Closes the poll. Only its author may close it, and a closed poll changes nothing.
async fn close(
    conn: &mut PgConnection,
    ctx: &CardActionContext,
    poll: PollState,
) -> Result<CardOutcome, CardError> {
    if ctx.actor_id != ctx.author_id {
        return Err(CardError::Forbidden);
    }
    if poll.closed {
        return Ok(CardOutcome::Unchanged);
    }
    let closed = PollState {
        closed: true,
        ..poll
    };
    Ok(CardOutcome::Changed(render(conn, ctx, closed).await?))
}

/// Reads the counts and the first voters of every option, then builds the render.
async fn render(
    conn: &mut PgConnection,
    ctx: &CardActionContext,
    poll: PollState,
) -> Result<CardRender, CardError> {
    let option_count = poll.options.len();
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT option_id, COUNT(*)::bigint FROM chat_poll_votes \
         WHERE message_id = $1 GROUP BY option_id",
    )
    .bind(ctx.message_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| CardError::Internal(err.to_string()))?;

    let mut counts = vec![0_i64; option_count];
    for (option_id, count) in rows {
        if let Some(slot) = option_index(&option_id, option_count).and_then(|i| counts.get_mut(i)) {
            *slot = count;
        }
    }

    let mut voters = Vec::with_capacity(option_count);
    for index in 0..option_count {
        let ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT voter_id FROM chat_poll_votes \
             WHERE message_id = $1 AND option_id = $2 \
             ORDER BY voter_id LIMIT $3",
        )
        .bind(ctx.message_id)
        .bind(option_id_for(index))
        .bind(VOTERS_SHOWN)
        .fetch_all(&mut *conn)
        .await
        .map_err(|err| CardError::Internal(err.to_string()))?;
        voters.push(ids);
    }

    let view = build_view(&poll, &counts, &voters, ctx.author_id);
    Ok(CardRender {
        state: state_value(&poll)?,
        view,
    })
}

/// Builds the view from the state, the counts and the voters of each option.
fn build_view(poll: &PollState, counts: &[i64], voters: &[Vec<Uuid>], author_id: Uuid) -> CardView {
    let fields = poll
        .options
        .iter()
        .zip(counts)
        .map(|(label, count)| CardField {
            label: label.clone(),
            value: count.to_string(),
        })
        .collect();

    let mut actions: Vec<CardAction> = poll
        .options
        .iter()
        .enumerate()
        .zip(voters)
        .map(|((index, label), option_voters)| CardAction {
            id: "vote".to_owned(),
            label: label.clone(),
            style: CardActionStyle::Default,
            value: Some(serde_json::json!({ "optionId": option_id_for(index) })),
            is_disabled: poll.closed,
            allowed_user_ids: None,
            selected_user_ids: option_voters.clone(),
        })
        .collect();
    actions.push(CardAction {
        id: "close".to_owned(),
        label: "Close poll".to_owned(),
        style: CardActionStyle::Danger,
        value: None,
        is_disabled: poll.closed,
        allowed_user_ids: Some(vec![author_id]),
        selected_user_ids: Vec::new(),
    });

    CardView {
        card_type: CARD_TYPE.to_owned(),
        title: poll.question.clone(),
        text: None,
        status: poll.closed.then(|| "Closed".to_owned()),
        fields,
        actions,
    }
}

/// Validates `input` and returns the normalized question and options. Every error is reported
/// together, each on its own pointer under `/input`.
fn parse_input(input: &Value) -> Result<(String, Vec<String>), CardError> {
    let Value::Object(map) = input else {
        return Err(invalid(vec![field(
            "/input",
            "invalid",
            "Must be an object with question and options.",
        )]));
    };

    let mut errors = Vec::new();
    for key in map.keys() {
        if key != "question" && key != "options" {
            errors.push(field(
                &format!("/input/{}", escape_pointer(key)),
                "unknown",
                "Unknown field.",
            ));
        }
    }

    let question = match map.get("question") {
        Some(Value::String(raw)) => {
            let trimmed = raw.trim().to_owned();
            if (1..=MAX_QUESTION_CHARS).contains(&trimmed.chars().count()) {
                Some(trimmed)
            } else {
                errors.push(field(
                    "/input/question",
                    "invalid",
                    "Must be 1 to 200 characters after trimming.",
                ));
                None
            }
        }
        _ => {
            errors.push(field("/input/question", "invalid", "Must be a string."));
            None
        }
    };

    let options = parse_options(map.get("options"), &mut errors);

    match (question, options) {
        (Some(question), Some(options)) if errors.is_empty() => Ok((question, options)),
        _ => Err(invalid(errors)),
    }
}

/// Checks the options list and returns the trimmed options when all of them are valid.
fn parse_options(raw: Option<&Value>, errors: &mut Vec<FieldError>) -> Option<Vec<String>> {
    let Some(Value::Array(items)) = raw else {
        errors.push(field("/input/options", "invalid", "Must be an array."));
        return None;
    };
    if !(MIN_OPTIONS..=MAX_OPTIONS).contains(&items.len()) {
        errors.push(field("/input/options", "invalid", "Give 2 to 10 options."));
    }

    let mut options: Vec<String> = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let pointer = format!("/input/options/{index}");
        let Value::String(raw_option) = item else {
            errors.push(field(&pointer, "invalid", "Must be a string."));
            continue;
        };
        let trimmed = raw_option.trim().to_owned();
        if !(1..=MAX_OPTION_CHARS).contains(&trimmed.chars().count()) {
            errors.push(field(
                &pointer,
                "invalid",
                "Must be 1 to 80 characters after trimming.",
            ));
            continue;
        }
        if options.contains(&trimmed) {
            errors.push(field(
                &pointer,
                "duplicate",
                "Must differ from the options before it.",
            ));
            continue;
        }
        options.push(trimmed);
    }

    if errors.is_empty() {
        Some(options)
    } else {
        None
    }
}

/// The option id a `vote` action names. Anything but `o<i>` for an existing option is a 400.
fn parse_option_id(value: Option<&Value>, option_count: usize) -> Result<String, CardError> {
    let named = value
        .and_then(|v| v.get("optionId"))
        .and_then(Value::as_str);
    named
        .filter(|id| option_index(id, option_count).is_some())
        .map(str::to_owned)
        .ok_or_else(|| {
            invalid(vec![field(
                "/value/optionId",
                "invalid",
                "Must be the id of an option of this poll.",
            )])
        })
}

/// The index an option id names, when it is `o<i>` with `i` below `option_count`.
fn option_index(option_id: &str, option_count: usize) -> Option<usize> {
    (0..option_count).find(|index| option_id_for(*index) == option_id)
}

fn option_id_for(index: usize) -> String {
    format!("o{index}")
}

fn state_value(state: &PollState) -> Result<Value, CardError> {
    serde_json::to_value(state).map_err(|err| CardError::Internal(format!("poll state: {err}")))
}

fn field(pointer: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: pointer.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}

fn invalid(errors: Vec<FieldError>) -> CardError {
    CardError::Invalid(errors)
}

/// Escapes one object key for a JSON Pointer (RFC 6901).
fn escape_pointer(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
mod tests {
    use super::*;
    use achilles_auth::OrgRole;
    use serde_json::json;

    fn create_ctx() -> CardCreateContext {
        CardCreateContext {
            conversation_id: Uuid::nil(),
            host_org_id: None,
            author_org_id: Uuid::nil(),
            author_id: Uuid::nil(),
            author_role: OrgRole::Member,
        }
    }

    fn created(input: &Value) -> Result<CardCreated, CardError> {
        PollCardHandler.create(&create_ctx(), input)
    }

    fn pointers(err: CardError) -> Vec<String> {
        match err {
            CardError::Invalid(errors) => {
                let mut fields: Vec<String> = errors.into_iter().map(|e| e.field).collect();
                fields.sort();
                fields
            }
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn create_trims_and_normalizes_the_input() {
        let ok = created(&json!({ "question": "  Lunch?  ", "options": [" A ", "B"] })).unwrap();
        assert_eq!(
            ok.normalized_input,
            json!({ "question": "Lunch?", "options": ["A", "B"] })
        );
        assert_eq!(ok.view.title, "Lunch?");
        assert_eq!(ok.view.status, None);
        let labels: Vec<&str> = ok.view.fields.iter().map(|f| f.label.as_str()).collect();
        assert_eq!(labels, vec!["A", "B"]);
        let values: Vec<&str> = ok.view.fields.iter().map(|f| f.value.as_str()).collect();
        assert_eq!(values, vec!["0", "0"]);
    }

    #[test]
    fn the_view_has_one_vote_action_per_option_and_a_close_action() {
        let ok = created(&json!({ "question": "Q", "options": ["A", "B"] })).unwrap();
        let ids: Vec<(&str, Option<Value>)> = ok
            .view
            .actions
            .iter()
            .map(|a| (a.id.as_str(), a.value.clone()))
            .collect();
        assert_eq!(
            ids,
            vec![
                ("vote", Some(json!({ "optionId": "o0" }))),
                ("vote", Some(json!({ "optionId": "o1" }))),
                ("close", None),
            ]
        );
        let close = ok.view.actions.last().unwrap();
        assert_eq!(close.label, "Close poll");
        assert_eq!(close.style, CardActionStyle::Danger);
        assert_eq!(close.allowed_user_ids, Some(vec![Uuid::nil()]));
        assert!(!close.is_disabled);
    }

    #[test]
    fn a_closed_view_disables_every_action_and_sets_the_status() {
        let state = PollState {
            question: "Q".to_owned(),
            options: vec!["A".to_owned(), "B".to_owned()],
            closed: true,
        };
        let view = build_view(
            &state,
            &[1, 0],
            &[vec![Uuid::nil()], Vec::new()],
            Uuid::nil(),
        );
        assert_eq!(view.status.as_deref(), Some("Closed"));
        assert!(view.actions.iter().all(|a| a.is_disabled));
        let first = view.actions.first().unwrap();
        assert_eq!(first.selected_user_ids, vec![Uuid::nil()]);
        assert_eq!(view.fields.first().unwrap().value, "1");
    }

    #[test]
    fn option_count_out_of_range_is_reported_on_the_options_pointer() {
        assert_eq!(
            pointers(created(&json!({ "question": "Q", "options": ["A"] })).unwrap_err()),
            vec!["/input/options"]
        );
        let eleven: Vec<String> = (0..11).map(|i| format!("o{i}")).collect();
        assert_eq!(
            pointers(created(&json!({ "question": "Q", "options": eleven })).unwrap_err()),
            vec!["/input/options"]
        );
    }

    #[test]
    fn a_duplicate_option_is_reported_on_the_later_index() {
        assert_eq!(
            pointers(created(&json!({ "question": "Q", "options": ["A", "A"] })).unwrap_err()),
            vec!["/input/options/1"]
        );
        // Trimming happens before the comparison.
        assert_eq!(
            pointers(created(&json!({ "question": "Q", "options": ["A", " A "] })).unwrap_err()),
            vec!["/input/options/1"]
        );
    }

    #[test]
    fn question_and_option_lengths_are_checked_after_trimming() {
        assert_eq!(
            pointers(created(&json!({ "question": "   ", "options": ["A", "B"] })).unwrap_err()),
            vec!["/input/question"]
        );
        let long_question = "q".repeat(201);
        assert_eq!(
            pointers(
                created(&json!({ "question": long_question, "options": ["A", "B"] })).unwrap_err()
            ),
            vec!["/input/question"]
        );
        let long_option = "o".repeat(81);
        assert_eq!(
            pointers(
                created(&json!({ "question": "Q", "options": ["A", long_option] })).unwrap_err()
            ),
            vec!["/input/options/1"]
        );
    }

    #[test]
    fn several_breaches_are_reported_together() {
        assert_eq!(
            pointers(created(&json!({ "options": ["A", "A"] })).unwrap_err()),
            vec!["/input/options/1", "/input/question"]
        );
    }

    #[test]
    fn unknown_input_fields_and_non_object_input_are_refused() {
        assert_eq!(
            pointers(
                created(&json!({ "question": "Q", "options": ["A", "B"], "extra": 1 }))
                    .unwrap_err()
            ),
            vec!["/input/extra"]
        );
        assert_eq!(pointers(created(&json!("Q")).unwrap_err()), vec!["/input"]);
    }

    #[test]
    fn option_ids_must_name_an_existing_option() {
        assert_eq!(
            parse_option_id(Some(&json!({ "optionId": "o1" })), 2).unwrap(),
            "o1"
        );
        for bad in [
            json!({ "optionId": "o2" }),
            json!({ "optionId": "o01" }),
            json!({ "optionId": 1 }),
        ] {
            assert!(matches!(
                parse_option_id(Some(&bad), 2),
                Err(CardError::Invalid(_))
            ));
        }
        assert!(matches!(
            parse_option_id(None, 2),
            Err(CardError::Invalid(_))
        ));
    }
}
