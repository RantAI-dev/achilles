//! Canonical request hashing for idempotent calendar event creation. Equivalent
//! requests hash alike: attendee order and conference key order never matter.

use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::validate::ValidatedEvent;

/// Length-prefixed field writer so neighbouring fields cannot bleed into each other.
struct Canon {
    hasher: Sha256,
}

impl Canon {
    fn new() -> Self {
        Self {
            hasher: Sha256::new(),
        }
    }

    fn field(&mut self, bytes: &[u8]) {
        let len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        self.hasher.update(len.to_be_bytes());
        self.hasher.update(bytes);
    }

    fn str_field(&mut self, value: &str) {
        self.field(value.as_bytes());
    }

    fn opt_str(&mut self, value: Option<&str>) {
        match value {
            Some(text) => {
                self.field(b"some");
                self.str_field(text);
            }
            None => self.field(b"none"),
        }
    }

    fn opt_uuid(&mut self, value: Option<Uuid>) {
        match value {
            Some(id) => {
                self.field(b"some");
                self.str_field(&id.to_string());
            }
            None => self.field(b"none"),
        }
    }

    fn opt_i64(&mut self, value: Option<i64>) {
        match value {
            Some(n) => {
                self.field(b"some");
                self.field(&n.to_be_bytes());
            }
            None => self.field(b"none"),
        }
    }

    fn boolean(&mut self, value: bool) {
        self.field(if value { b"true" } else { b"false" });
    }

    fn finish(self) -> [u8; 32] {
        self.hasher.finalize().into()
    }
}

/// The JSON encoding with every object's keys sorted recursively. Arrays keep
/// their order; only object key order is canonicalized away.
fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = String::from("{");
            for (idx, key) in keys.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                match map.get(*key) {
                    Some(inner) => out.push_str(&canonical_json(inner)),
                    None => out.push_str("null"),
                }
            }
            out.push('}');
            out
        }
        Value::Array(items) => {
            let mut out = String::from("[");
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(item));
            }
            out.push(']');
            out
        }
        // JavaScript collapses `1` and `1.0` (and `-0.0` to `0`), so a finite integral float
        // must serialize as the integer the demo door would hash; fractions keep serde's text.
        Value::Number(number) => {
            if let Some(int) = number.as_i64() {
                int.to_string()
            } else if let Some(uint) = number.as_u64() {
                uint.to_string()
            } else {
                match number.as_f64() {
                    Some(f)
                        if f.is_finite()
                            && f.fract() == 0.0
                            && (-9_223_372_036_854_775_808.0..9_223_372_036_854_775_808.0)
                                .contains(&f) =>
                    {
                        (f as i64).to_string()
                    }
                    Some(f)
                        if f.is_finite()
                            && f.fract() == 0.0
                            && (9_223_372_036_854_775_808.0..18_446_744_073_709_551_616.0)
                                .contains(&f) =>
                    {
                        (f as u64).to_string()
                    }
                    _ => serde_json::to_string(&Value::Number(number.clone())).unwrap_or_default(),
                }
            }
        }
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// The SHA-256 of the canonical create request: the validated fields, attendee ids
/// sorted ascending (the organizer is already stripped), conference keys sorted,
/// and the canonical RRULE. `rrule_canonical` is `None` for a single event.
#[must_use]
pub fn calendar_event_request_hash(
    valid: &ValidatedEvent,
    rrule_canonical: Option<&str>,
) -> [u8; 32] {
    let mut canon = Canon::new();
    canon.str_field("calendar_event_create");
    canon.field(&1_u64.to_be_bytes());
    canon.str_field(&valid.title);
    canon.str_field(&valid.description);
    canon.str_field(&valid.location);
    canon.str_field(&valid.layer);
    canon.opt_uuid(valid.team_id);
    canon.str_field(&valid.kind);
    canon.str_field(&valid.show_as);
    canon.str_field(&valid.visibility);
    canon.str_field(&valid.color);
    canon.opt_uuid(valid.room_id);
    canon.opt_uuid(valid.agenda_doc_id);
    match &valid.conference {
        Some(conference) => {
            canon.field(b"some");
            canon.str_field(&canonical_json(conference));
        }
        None => canon.field(b"none"),
    }
    let mut attendee_ids: Vec<Uuid> = valid.attendee_ids.clone();
    attendee_ids.sort();
    canon.field(&(attendee_ids.len() as u64).to_be_bytes());
    for id in &attendee_ids {
        canon.str_field(&id.to_string());
    }
    canon.boolean(valid.is_all_day);
    canon.opt_str(valid.start_local.as_deref());
    canon.opt_str(valid.time_zone.as_deref());
    canon.opt_i64(valid.duration_minutes.map(i64::from));
    canon.opt_str(valid.start_on.as_deref());
    canon.opt_str(valid.end_on.as_deref());
    canon.opt_str(rrule_canonical);
    canon.opt_i64(valid.reminder_minutes.map(i64::from));
    canon.finish()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::events::validate::ValidatedEvent;

    fn valid() -> ValidatedEvent {
        ValidatedEvent {
            title: "Standup".to_owned(),
            layer: "personal".to_owned(),
            team_id: None,
            kind: "event".to_owned(),
            show_as: "busy".to_owned(),
            visibility: "default".to_owned(),
            description: String::new(),
            location: String::new(),
            color: "blue".to_owned(),
            room_id: None,
            agenda_doc_id: None,
            conference: None,
            attendee_ids: vec![Uuid::from_u128(3), Uuid::from_u128(2)],
            is_all_day: false,
            start_local: Some("2027-01-20T09:00:00".to_owned()),
            time_zone: Some("Asia/Jakarta".to_owned()),
            duration_minutes: Some(30),
            start_at: None,
            end_at: None,
            start_on: None,
            end_on: None,
            sort_at: jiff::Timestamp::UNIX_EPOCH,
            reminder_minutes: None,
        }
    }

    #[test]
    fn attendee_order_and_conference_key_order_do_not_change_the_hash() {
        let mut a = valid();
        a.conference = Some(json!({"b": 1, "a": {"y": 2, "x": [3, {"k2": 2, "k1": 1}]}}));
        let mut b = valid();
        b.attendee_ids = vec![Uuid::from_u128(2), Uuid::from_u128(3)];
        b.conference = Some(json!({"a": {"x": [3, {"k1": 1, "k2": 2}], "y": 2}, "b": 1}));
        assert_eq!(
            calendar_event_request_hash(&a, None),
            calendar_event_request_hash(&b, None)
        );
    }

    #[test]
    fn integral_floats_hash_like_integers_but_fractions_do_not() {
        let mut a = valid();
        a.conference = Some(json!({"n": 1, "neg": 0}));
        let mut b = valid();
        b.conference = Some(json!({"n": 1.0, "neg": -0.0}));
        assert_eq!(
            calendar_event_request_hash(&a, None),
            calendar_event_request_hash(&b, None)
        );
        let mut c = valid();
        c.conference = Some(json!({"n": 1.5, "neg": 0}));
        assert_ne!(
            calendar_event_request_hash(&a, None),
            calendar_event_request_hash(&c, None)
        );
        assert_eq!(canonical_json(&json!({"n": 1.0})), "{\"n\":1}");
    }

    #[test]
    fn any_field_change_changes_the_hash() {
        let base = calendar_event_request_hash(&valid(), None);
        let mut title = valid();
        title.title = "Other".to_owned();
        assert_ne!(base, calendar_event_request_hash(&title, None));
        let mut rrule = valid();
        assert_ne!(
            base,
            calendar_event_request_hash(&rrule, Some("FREQ=DAILY;COUNT=3"))
        );
        rrule.reminder_minutes = Some(15);
        assert_ne!(
            calendar_event_request_hash(&valid(), Some("FREQ=DAILY;COUNT=3")),
            calendar_event_request_hash(&rrule, Some("FREQ=DAILY;COUNT=3"))
        );
    }
}
