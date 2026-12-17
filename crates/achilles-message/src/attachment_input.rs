//! The attachments of a send: the `attachmentIds` list, or the `attachments` list of objects that
//! carries a blob id and, for a voice message, `durationMs` and `waveform` (W4-24, docs/chat.md).
//! Both forms become one list of [`AttachmentInput`], and every field error of the list is reported
//! here, at the path the client sent.

use std::collections::HashSet;

use achilles_core::error::FieldError;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::error::MessageError;
use crate::types::Attachment;
use crate::validation::{
    MAX_ATTACHMENTS_PER_MESSAGE, digest_request_parts, field_error, request_hash_parts,
};

/// The longest `durationMs`: 24 hours. The shortest is 1 ms.
pub const MAX_DURATION_MS: i64 = 86_400_000;
/// The most bars in a waveform. Each bar is one byte, from 0 to 255.
pub const MAX_WAVEFORM_BARS: usize = 256;

/// The keys an `attachments` item may carry.
const OBJECT_KEYS: [&str; 3] = ["blobId", "durationMs", "waveform"];

/// Where an attachment sits in the request. It sets the field paths of its errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttachmentField {
    /// The item at this index of `attachments`.
    Object(usize),
    /// The id at this index of `attachmentIds`.
    Id(usize),
}

impl AttachmentField {
    /// The item's own field: `/attachments/0`, or `/attachmentIds/0`.
    #[must_use]
    pub fn item_path(self) -> String {
        match self {
            Self::Object(index) => format!("/attachments/{index}"),
            Self::Id(index) => format!("/attachmentIds/{index}"),
        }
    }

    /// The field of the blob id: `/attachments/0/blobId`. The old `attachmentIds` field reports at
    /// its item, as it always has.
    #[must_use]
    pub fn blob_id_path(self) -> String {
        match self {
            Self::Object(_) => format!("{}/blobId", self.item_path()),
            Self::Id(_) => self.item_path(),
        }
    }

    /// The field of one key of an `attachments` item: `/attachments/0/durationMs`.
    fn key_path(self, key: &str) -> String {
        format!("{}/{key}", self.item_path())
    }
}

/// One attachment of a send after parsing. `blob_id` is `None` when the item failed its own checks:
/// the error is already in the send's errors, and the item keeps its place in the list, so a send
/// with a broken attachment still counts as a send with attachments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttachmentInput {
    pub field: AttachmentField,
    pub blob_id: Option<Uuid>,
    /// The length of a voice message in milliseconds, from 1 to 86,400,000.
    pub duration_ms: Option<i32>,
    /// One byte per bar: 1 to 256 integers from 0 to 255.
    pub waveform: Option<Vec<u8>>,
}

impl AttachmentInput {
    fn unchecked(field: AttachmentField) -> Self {
        Self {
            field,
            blob_id: None,
            duration_ms: None,
            waveform: None,
        }
    }
}

/// Parses the `attachmentIds` of a send: at most 10 distinct, valid, non-nil UUIDs. An item error is
/// at `/attachmentIds/{i}`, and a list over the limit is at `/attachmentIds`.
#[must_use]
pub fn parse_attachment_ids(
    raw_ids: &[String],
    errors: &mut Vec<FieldError>,
) -> Vec<AttachmentInput> {
    if raw_ids.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        errors.push(field_error(
            "/attachmentIds",
            "too_many",
            "Attach at most 10 files per message.",
        ));
        return refused_list(AttachmentField::Id);
    }
    let mut seen = HashSet::with_capacity(raw_ids.len());
    raw_ids
        .iter()
        .enumerate()
        .map(|(index, raw)| {
            let field = AttachmentField::Id(index);
            AttachmentInput {
                field,
                blob_id: check_blob_id(Some(raw.as_str()), field, &mut seen, errors),
                duration_ms: None,
                waveform: None,
            }
        })
        .collect()
}

/// Parses the `attachments` of a send: a list of at most 10 objects. Not a list is `/attachments`
/// `invalid`; a list over the limit is `/attachments` `too_many`, and no item is checked.
#[must_use]
pub fn parse_attachment_objects(
    value: &Value,
    errors: &mut Vec<FieldError>,
) -> Vec<AttachmentInput> {
    let Value::Array(items) = value else {
        errors.push(field_error(
            "/attachments",
            "invalid",
            "Attachments must be a list of objects.",
        ));
        return Vec::new();
    };
    if items.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        errors.push(field_error(
            "/attachments",
            "too_many",
            "Attach at most 10 files per message.",
        ));
        return refused_list(AttachmentField::Object);
    }
    let mut seen = HashSet::with_capacity(items.len());
    items
        .iter()
        .enumerate()
        .map(|(index, item)| parse_object(AttachmentField::Object(index), item, &mut seen, errors))
        .collect()
}

/// The placeholders of a list refused as a whole. The send fails on its `too_many` error, so their
/// content is never used. The list stays non-empty so that the body check sees attachments, as it
/// does for a send that lists them.
fn refused_list(make: fn(usize) -> AttachmentField) -> Vec<AttachmentInput> {
    (0..=MAX_ATTACHMENTS_PER_MESSAGE)
        .map(|index| AttachmentInput::unchecked(make(index)))
        .collect()
}

fn parse_object(
    field: AttachmentField,
    item: &Value,
    seen: &mut HashSet<Uuid>,
    errors: &mut Vec<FieldError>,
) -> AttachmentInput {
    let Value::Object(keys) = item else {
        errors.push(field_error(
            &field.item_path(),
            "invalid",
            "Each attachment must be an object.",
        ));
        return AttachmentInput::unchecked(field);
    };
    if keys.keys().any(|key| !OBJECT_KEYS.contains(&key.as_str())) {
        errors.push(field_error(
            &field.item_path(),
            "invalid",
            "An attachment takes only blobId, durationMs and waveform.",
        ));
    }
    AttachmentInput {
        field,
        blob_id: check_blob_id(
            keys.get("blobId").and_then(Value::as_str),
            field,
            seen,
            errors,
        ),
        duration_ms: check_duration(keys.get("durationMs"), field, errors),
        waveform: check_waveform(keys.get("waveform"), field, errors),
    }
}

/// One blob id: a UUID that is not nil, and not repeated earlier in the send.
fn check_blob_id(
    raw: Option<&str>,
    field: AttachmentField,
    seen: &mut HashSet<Uuid>,
    errors: &mut Vec<FieldError>,
) -> Option<Uuid> {
    let path = field.blob_id_path();
    let id = match raw.map(Uuid::parse_str) {
        Some(Ok(id)) if !id.is_nil() => id,
        _ => {
            errors.push(field_error(&path, "invalid", "Use a valid attachment id."));
            return None;
        }
    };
    if seen.insert(id) {
        Some(id)
    } else {
        errors.push(field_error(&path, "duplicate", "Duplicate attachment id."));
        None
    }
}

/// `durationMs`: absent or `null` for none, otherwise a JSON integer from 1 to 86,400,000. `1.0` and
/// `1.5` are not integers here: `Value::as_i64` is `None` for any JSON number written with a point.
fn check_duration(
    raw: Option<&Value>,
    field: AttachmentField,
    errors: &mut Vec<FieldError>,
) -> Option<i32> {
    let value = match raw {
        None | Some(Value::Null) => return None,
        Some(value) => value,
    };
    let parsed = value
        .as_i64()
        .filter(|ms| (1..=MAX_DURATION_MS).contains(ms))
        .and_then(|ms| i32::try_from(ms).ok());
    if parsed.is_none() {
        errors.push(field_error(
            &field.key_path("durationMs"),
            "invalid",
            "Use a whole number of milliseconds from 1 to 86400000.",
        ));
    }
    parsed
}

/// `waveform`: absent or `null` for none, otherwise 1 to 256 JSON integers from 0 to 255. A list of
/// the wrong length is an error at the waveform; the first bad entry is an error at its index, and
/// the entries after it are not checked.
fn check_waveform(
    raw: Option<&Value>,
    field: AttachmentField,
    errors: &mut Vec<FieldError>,
) -> Option<Vec<u8>> {
    let bars = match raw {
        None | Some(Value::Null) => return None,
        Some(Value::Array(bars)) if !bars.is_empty() && bars.len() <= MAX_WAVEFORM_BARS => bars,
        Some(_) => {
            errors.push(field_error(
                &field.key_path("waveform"),
                "invalid",
                "Use a waveform of 1 to 256 whole numbers from 0 to 255.",
            ));
            return None;
        }
    };
    let mut out = Vec::with_capacity(bars.len());
    for (index, bar) in bars.iter().enumerate() {
        let byte = bar
            .as_i64()
            .filter(|value| (0..=255).contains(value))
            .and_then(|value| u8::try_from(value).ok());
        match byte {
            Some(byte) => out.push(byte),
            None => {
                errors.push(field_error(
                    &format!("{}/{index}", field.key_path("waveform")),
                    "invalid",
                    "Use whole numbers from 0 to 255.",
                ));
                return None;
            }
        }
    }
    Some(out)
}

/// The idempotency hash of a send with attachments (decision 15). Without media it is the hash
/// `compute_request_hash` gives for the same ids. With media, one `["media", [...]]` part follows
/// the other parts: `[blobId, durationMs or null, waveform or null]` for each attachment, in request
/// order.
pub(crate) fn compute_send_request_hash(
    stored_body: &str,
    attachments: &[Attachment],
    thread_root_id: Option<Uuid>,
    mention_user_ids: &[Uuid],
    mention_group_ids: &[Uuid],
    has_mention_all: bool,
    reply_to: Option<Uuid>,
) -> Result<[u8; 32], MessageError> {
    let ids: Vec<Uuid> = attachments.iter().map(|att| att.blob_id).collect();
    let mut parts = request_hash_parts(
        stored_body,
        &ids,
        thread_root_id,
        mention_user_ids,
        mention_group_ids,
        has_mention_all,
        reply_to,
    );
    if attachments
        .iter()
        .any(|att| att.duration_ms.is_some() || att.waveform.is_some())
    {
        let media: Vec<Value> = attachments
            .iter()
            .map(|att| {
                json!([
                    att.blob_id.hyphenated().to_string(),
                    att.duration_ms,
                    att.waveform
                ])
            })
            .collect();
        parts.push(json!(["media", media]));
    }
    digest_request_parts(&parts)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::indexing_slicing, reason = "tests")]
mod tests {
    use serde_json::{Map, json};

    use super::*;

    const BLOB: &str = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";
    const OTHER: &str = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d91";
    const NIL: &str = "00000000-0000-0000-0000-000000000000";

    fn id(raw: &str) -> Uuid {
        Uuid::parse_str(raw).unwrap()
    }

    fn pair(field: &str, code: &str) -> (String, String) {
        (field.to_owned(), code.to_owned())
    }

    fn pairs(errors: &[FieldError]) -> Vec<(String, String)> {
        errors
            .iter()
            .map(|e| (e.field.clone(), e.code.clone()))
            .collect()
    }

    fn objects(value: &Value) -> (Vec<AttachmentInput>, Vec<(String, String)>) {
        let mut errors = Vec::new();
        let list = parse_attachment_objects(value, &mut errors);
        (list, pairs(&errors))
    }

    fn ids(raw: &[&str]) -> (Vec<AttachmentInput>, Vec<(String, String)>) {
        let raw: Vec<String> = raw.iter().map(|s| (*s).to_owned()).collect();
        let mut errors = Vec::new();
        let list = parse_attachment_ids(&raw, &mut errors);
        (list, pairs(&errors))
    }

    /// One `attachments` item: a valid blob id plus one more key.
    fn with(key: &str, value: Value) -> Value {
        let mut map = Map::new();
        map.insert("blobId".to_owned(), json!(BLOB));
        map.insert(key.to_owned(), value);
        Value::Object(map)
    }

    #[test]
    fn field_paths_follow_the_request_shape() {
        assert_eq!(AttachmentField::Object(2).item_path(), "/attachments/2");
        assert_eq!(
            AttachmentField::Object(2).blob_id_path(),
            "/attachments/2/blobId"
        );
        assert_eq!(AttachmentField::Id(2).item_path(), "/attachmentIds/2");
        assert_eq!(AttachmentField::Id(2).blob_id_path(), "/attachmentIds/2");
    }

    #[test]
    fn a_valid_list_keeps_request_order_and_media() {
        let value = json!([
            { "blobId": BLOB, "durationMs": 1500, "waveform": [0, 255] },
            { "blobId": OTHER }
        ]);
        let (list, errors) = objects(&value);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(
            list[0],
            AttachmentInput {
                field: AttachmentField::Object(0),
                blob_id: Some(id(BLOB)),
                duration_ms: Some(1500),
                waveform: Some(vec![0, 255]),
            }
        );
        assert_eq!(
            list[1],
            AttachmentInput {
                field: AttachmentField::Object(1),
                blob_id: Some(id(OTHER)),
                duration_ms: None,
                waveform: None,
            }
        );
    }

    /// Behaviours 15 and 16: the list is an array, and it holds at most 10 items.
    #[test]
    fn the_list_is_an_array_of_at_most_ten_items() {
        assert_eq!(
            objects(&json!("x")).1,
            vec![pair("/attachments", "invalid")]
        );
        assert_eq!(objects(&json!(5)).1, vec![pair("/attachments", "invalid")]);
        assert_eq!(objects(&json!({})).1, vec![pair("/attachments", "invalid")]);
        assert!(objects(&json!([])).1.is_empty());

        let distinct: Vec<Value> = (1..=10_u128)
            .map(|n| json!({ "blobId": Uuid::from_u128(n).to_string() }))
            .collect();
        let ten = Value::Array(distinct);
        let (list, errors) = objects(&ten);
        assert!(errors.is_empty());
        assert_eq!(list.len(), 10);

        let eleven = Value::Array(vec![json!({ "blobId": "not-a-uuid" }); 11]);
        let (list, errors) = objects(&eleven);
        assert_eq!(errors, vec![pair("/attachments", "too_many")]);
        assert_eq!(list.len(), 11);
        assert!(list.iter().all(|att| att.blob_id.is_none()));
    }

    /// Behaviour 17: an item is an object, and it carries only the three keys.
    #[test]
    fn an_item_is_an_object_with_known_keys() {
        assert_eq!(
            objects(&json!(["x"])).1,
            vec![pair("/attachments/0", "invalid")]
        );
        assert_eq!(
            objects(&json!([5])).1,
            vec![pair("/attachments/0", "invalid")]
        );
        assert_eq!(
            objects(&json!([{ "blobId": BLOB, "foo": 1 }])).1,
            vec![pair("/attachments/0", "invalid")]
        );
    }

    /// Behaviour 18: the blob id is present, a UUID that is not nil, and unique in the list.
    #[test]
    fn a_blob_id_is_required_non_nil_and_unique() {
        for item in [
            json!({ "durationMs": 5 }),
            json!({ "blobId": 12 }),
            json!({ "blobId": "not-a-uuid" }),
            json!({ "blobId": NIL }),
        ] {
            assert_eq!(
                objects(&json!([item.clone()])).1,
                vec![pair("/attachments/0/blobId", "invalid")],
                "{item}"
            );
        }
        assert_eq!(
            objects(&json!([{ "blobId": BLOB }, { "blobId": BLOB }])).1,
            vec![pair("/attachments/1/blobId", "duplicate")]
        );
    }

    /// Behaviour 19: `durationMs` is absent or null, or an integer from 1 to 86,400,000. `1.0` is not
    /// an integer, so it fails like `1.5`.
    #[test]
    fn duration_ms_is_an_integer_from_one_to_a_day() {
        for value in [1, 86_400_000] {
            let (list, errors) = objects(&json!([with("durationMs", json!(value))]));
            assert!(errors.is_empty(), "{value}: {errors:?}");
            assert_eq!(list[0].duration_ms, Some(value));
        }
        for absent in [
            json!([{ "blobId": BLOB }]),
            json!([with("durationMs", Value::Null)]),
        ] {
            let (list, errors) = objects(&absent);
            assert!(errors.is_empty(), "{absent}: {errors:?}");
            assert_eq!(list[0].duration_ms, None);
        }
        for bad in [
            json!(0),
            json!(-1),
            json!(86_400_001),
            json!(1.5),
            json!(1.0),
            json!("5"),
            json!(true),
        ] {
            assert_eq!(
                objects(&json!([with("durationMs", bad.clone())])).1,
                vec![pair("/attachments/0/durationMs", "invalid")],
                "{bad}"
            );
        }
    }

    /// Behaviour 20: the waveform is absent or null, or 1 to 256 integers from 0 to 255.
    #[test]
    fn waveform_is_one_to_256_bytes() {
        let full: Vec<Value> = (0..256).map(|i| json!(i)).collect();
        for value in [json!([7]), json!([0, 255]), Value::Array(full)] {
            let len = value.as_array().map(Vec::len);
            let (list, errors) = objects(&json!([with("waveform", value.clone())]));
            assert!(errors.is_empty(), "{errors:?}");
            assert_eq!(list[0].waveform.as_ref().map(Vec::len), len);
        }
        let (list, errors) = objects(&json!([with("waveform", Value::Null)]));
        assert!(errors.is_empty());
        assert_eq!(list[0].waveform, None);

        for bad in [json!([]), json!(5), json!("x"), json!({})] {
            assert_eq!(
                objects(&json!([with("waveform", bad.clone())])).1,
                vec![pair("/attachments/0/waveform", "invalid")],
                "{bad}"
            );
        }
        let too_long: Vec<Value> = (0..257).map(|i| json!(i % 256)).collect();
        assert_eq!(
            objects(&json!([with("waveform", Value::Array(too_long))])).1,
            vec![pair("/attachments/0/waveform", "invalid")]
        );
        for entry in [json!(-1), json!(256), json!(1.5), json!("3"), json!(null)] {
            assert_eq!(
                objects(&json!([with("waveform", json!([1, entry.clone(), 2]))])).1,
                vec![pair("/attachments/0/waveform/1", "invalid")],
                "{entry}"
            );
        }
        // One error per attachment: the first bad entry is reported, the rest are not checked.
        assert_eq!(
            objects(&json!([with("waveform", json!([1, -1, 300]))])).1,
            vec![pair("/attachments/0/waveform/1", "invalid")]
        );
    }

    /// `attachmentIds` keeps its old paths, its limit and its checks.
    #[test]
    fn attachment_ids_keep_their_paths_and_limits() {
        let (list, errors) = ids(&[BLOB, OTHER]);
        assert!(errors.is_empty());
        assert_eq!(list[1].field, AttachmentField::Id(1));
        assert_eq!(list[1].blob_id, Some(id(OTHER)));

        assert_eq!(ids(&["bad"]).1, vec![pair("/attachmentIds/0", "invalid")]);
        assert_eq!(ids(&[NIL]).1, vec![pair("/attachmentIds/0", "invalid")]);
        assert_eq!(
            ids(&[BLOB, BLOB]).1,
            vec![pair("/attachmentIds/1", "duplicate")]
        );
        let eleven = [BLOB; 11];
        let (list, errors) = ids(&eleven);
        assert_eq!(errors, vec![pair("/attachmentIds", "too_many")]);
        assert_eq!(list.len(), 11);
    }
}
