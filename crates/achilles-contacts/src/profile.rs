//! A member's directory profile: department, job title, IANA time zone and working hours (W2-7).

use achilles_auth::OrgRole;
use achilles_core::error::FieldError;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::caller::Caller;
use crate::directory::{DirectoryEntry, fetch_eligible_entry};
use crate::error::ContactsError;
use crate::members::{MembershipStatus, find_for_update as find_membership_for_update};
use crate::teams::validate::field_error;
use crate::time_zones;

/// Maximum length in characters for a member's job title.
pub const MAX_JOB_TITLE_LEN: usize = 120;

/// Days and local hours a member works, in their own time zone.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkingHours {
    pub days: Vec<u8>,
    pub start: String,
    pub end: String,
}

/// Compact database representation of [`WorkingHours`]: bitmask (`bit 0 = Monday`) and minutes from
/// local midnight.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EncodedWorkingHours {
    pub days_mask: i16,
    pub start_min: i16,
    pub end_min: i16,
}

/// Input to update a member's profile. `None` leaves the field unchanged; `Some(None)` clears it
/// (`job_title: Some(None)` is rejected with `400`).
#[derive(Clone, Debug, Default)]
pub struct UpdateMemberProfile {
    pub department_id: Option<Option<String>>,
    pub job_title: Option<Option<String>>,
    pub time_zone: Option<Option<String>>,
    pub working_hours: Option<Option<WorkingHours>>,
}

/// Updates member directory profiles within the caller's organization.
#[derive(Clone, Debug)]
pub struct ProfileService {
    pool: PgPool,
}

enum Patch<T> {
    Keep,
    Set(T),
}

struct ValidatedProfilePatch {
    department_id: Patch<Option<Uuid>>,
    job_title: Patch<String>,
    time_zone: Patch<Option<String>>,
    working_hours: Patch<Option<EncodedWorkingHours>>,
}

impl ProfileService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Sets or clears a member's department, job title, time zone and working hours.
    pub async fn update(
        &self,
        caller: &Caller,
        target_user_id: Uuid,
        input: UpdateMemberProfile,
    ) -> Result<DirectoryEntry, ContactsError> {
        caller.require_not_guest()?;
        caller.require_org_admin()?;

        let validated = validate_profile_patch(input)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;

        let Some(target) =
            find_membership_for_update(&mut tx, caller.org_id, target_user_id).await?
        else {
            return Err(ContactsError::NotFound);
        };

        if target.status == MembershipStatus::Deactivated {
            return Err(ContactsError::Conflict(
                "Cannot change the profile of a deactivated member.",
            ));
        }
        if target.role == OrgRole::Guest {
            return Err(ContactsError::field(
                "/userId",
                "invalid",
                "Guests do not have a directory profile.",
            ));
        }

        if let Patch::Set(Some(dept_id)) = validated.department_id {
            // FOR KEY SHARE synchronizes with concurrent department deletion so a missing or
            // concurrently deleted department returns 400 /departmentId rather than an FK error.
            let exists: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM departments WHERE id = $1 AND org_id = $2 FOR KEY SHARE",
            )
            .bind(dept_id)
            .bind(caller.org_id)
            .fetch_optional(&mut *tx)
            .await?;
            if exists.is_none() {
                return Err(ContactsError::field(
                    "/departmentId",
                    "invalid",
                    "Department must belong to this organization.",
                ));
            }
        }

        let current = sqlx::query_as::<
            _,
            (
                Option<Uuid>,
                String,
                Option<String>,
                Option<i16>,
                Option<i16>,
                Option<i16>,
            ),
        >(
            "SELECT department_id, job_title, time_zone, work_days, work_start_min, work_end_min \
             FROM org_members WHERE org_id = $1 AND user_id = $2",
        )
        .bind(caller.org_id)
        .bind(target_user_id)
        .fetch_one(&mut *tx)
        .await?;

        let (old_dept, old_title, old_tz, old_days, old_start, old_end) = current;
        let old_wh = match (old_days, old_start, old_end) {
            (Some(days_mask), Some(start_min), Some(end_min)) => Some(EncodedWorkingHours {
                days_mask,
                start_min,
                end_min,
            }),
            _ => None,
        };

        let new_dept = match validated.department_id {
            Patch::Keep => old_dept,
            Patch::Set(v) => v,
        };
        let new_title = match validated.job_title {
            Patch::Keep => old_title.clone(),
            Patch::Set(v) => v,
        };
        let new_tz = match validated.time_zone {
            Patch::Keep => old_tz.clone(),
            Patch::Set(v) => v,
        };
        let new_wh = match validated.working_hours {
            Patch::Keep => old_wh,
            Patch::Set(v) => v,
        };

        let mut changed_fields = Vec::new();
        if new_dept != old_dept {
            changed_fields.push("departmentId");
        }
        if new_title != old_title {
            changed_fields.push("jobTitle");
        }
        if new_tz != old_tz {
            changed_fields.push("timeZone");
        }
        if new_wh != old_wh {
            changed_fields.push("workingHours");
        }

        if !changed_fields.is_empty() {
            let (work_days, work_start_min, work_end_min) = match new_wh {
                Some(wh) => (Some(wh.days_mask), Some(wh.start_min), Some(wh.end_min)),
                None => (None, None, None),
            };
            sqlx::query(
                "UPDATE org_members \
                 SET department_id = $1, job_title = $2, time_zone = $3, \
                     work_days = $4, work_start_min = $5, work_end_min = $6, updated_at = now() \
                 WHERE org_id = $7 AND user_id = $8",
            )
            .bind(new_dept)
            .bind(&new_title)
            .bind(&new_tz)
            .bind(work_days)
            .bind(work_start_min)
            .bind(work_end_min)
            .bind(caller.org_id)
            .bind(target_user_id)
            .execute(&mut *tx)
            .await?;

            caller
                .audit(
                    &mut tx,
                    "member.profile_changed",
                    "user",
                    target_user_id,
                    json!({
                        "userId": target_user_id.to_string(),
                        "fields": changed_fields,
                    }),
                )
                .await?;
        }

        let entry = fetch_eligible_entry(&mut tx, caller.org_id, target_user_id)
            .await?
            .ok_or(ContactsError::NotFound)?;
        tx.commit().await?;
        Ok(entry)
    }
}

fn validate_profile_patch(
    input: UpdateMemberProfile,
) -> Result<ValidatedProfilePatch, ContactsError> {
    let mut errors = Vec::new();

    let department_id = match input.department_id {
        None => Patch::Keep,
        Some(None) => Patch::Set(None),
        Some(Some(raw)) => match Uuid::parse_str(&raw) {
            Ok(id) => Patch::Set(Some(id)),
            Err(_) => {
                errors.push(field_error(
                    "/departmentId",
                    "invalid",
                    "Use a valid department id or null.",
                ));
                Patch::Keep
            }
        },
    };

    let job_title = match input.job_title {
        None => Patch::Keep,
        Some(None) => {
            errors.push(field_error(
                "/jobTitle",
                "invalid",
                "Job title cannot be null; use an empty string to clear it.",
            ));
            Patch::Keep
        }
        Some(Some(raw)) => match validate_job_title(&raw) {
            Ok(trimmed) => Patch::Set(trimmed),
            Err(err) => {
                errors.push(err);
                Patch::Keep
            }
        },
    };

    let time_zone = match input.time_zone {
        None => Patch::Keep,
        Some(None) => Patch::Set(None),
        Some(Some(raw)) => {
            if time_zones::is_valid(&raw) {
                Patch::Set(Some(raw))
            } else {
                errors.push(field_error(
                    "/timeZone",
                    "invalid",
                    "Use an exact IANA time zone name from the supported list.",
                ));
                Patch::Keep
            }
        }
    };

    let working_hours = match input.working_hours {
        None => Patch::Keep,
        Some(None) => Patch::Set(None),
        Some(Some(wh)) => match validate_working_hours(&wh, &mut errors) {
            Some(encoded) => Patch::Set(Some(encoded)),
            None => Patch::Keep,
        },
    };

    if errors.is_empty() {
        Ok(ValidatedProfilePatch {
            department_id,
            job_title,
            time_zone,
            working_hours,
        })
    } else {
        Err(ContactsError::Invalid(errors))
    }
}

/// Trims `raw` and ensures it is at most 120 characters with no control characters.
pub fn validate_job_title(raw: &str) -> Result<String, FieldError> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_JOB_TITLE_LEN || trimmed.chars().any(char::is_control) {
        return Err(field_error(
            "/jobTitle",
            "invalid",
            "Use at most 120 characters without control characters.",
        ));
    }
    Ok(trimmed.to_owned())
}

/// Validates working hours (`days` 1..=7 non-empty without duplicates, `start` HH:MM 00:00..23:59,
/// `end` HH:MM 00:01..24:00, `start < end`). Appends field errors for every invalid field.
pub fn validate_working_hours(
    wh: &WorkingHours,
    errors: &mut Vec<FieldError>,
) -> Option<EncodedWorkingHours> {
    let days_mask = encode_days(&wh.days);
    if days_mask.is_none() {
        errors.push(field_error(
            "/workingHours/days",
            "invalid",
            "Provide one or more unique ISO weekdays between 1 and 7.",
        ));
    }

    let start_min = parse_start_minutes(&wh.start);
    if start_min.is_none() {
        errors.push(field_error(
            "/workingHours/start",
            "invalid",
            "Use HH:MM between 00:00 and 23:59.",
        ));
    }

    let end_min = parse_end_minutes(&wh.end);
    if end_min.is_none() {
        errors.push(field_error(
            "/workingHours/end",
            "invalid",
            "Use HH:MM between 00:01 and 24:00.",
        ));
    } else if let (Some(start), Some(end)) = (start_min, end_min)
        && start >= end
    {
        errors.push(field_error(
            "/workingHours/end",
            "invalid",
            "End time must be later than start time.",
        ));
        return None;
    }

    match (days_mask, start_min, end_min) {
        (Some(days_mask), Some(start_min), Some(end_min)) if start_min < end_min => {
            Some(EncodedWorkingHours {
                days_mask,
                start_min,
                end_min,
            })
        }
        _ => None,
    }
}

/// Converts database working-hour columns into an API [`WorkingHours`] with days sorted ascending.
#[must_use]
pub fn decode_working_hours(
    days_mask: Option<i16>,
    start_min: Option<i16>,
    end_min: Option<i16>,
) -> Option<WorkingHours> {
    let (Some(mask), Some(start), Some(end)) = (days_mask, start_min, end_min) else {
        return None;
    };
    let mut days = Vec::with_capacity(7);
    for day in 1_u8..=7 {
        if (mask & (1_i16 << (day - 1))) != 0 {
            days.push(day);
        }
    }
    Some(WorkingHours {
        days,
        start: format_minutes(start),
        end: format_minutes(end),
    })
}

fn encode_days(days: &[u8]) -> Option<i16> {
    if days.is_empty() {
        return None;
    }
    let mut mask = 0_i16;
    for &day in days {
        if !(1..=7).contains(&day) {
            return None;
        }
        let bit = 1_i16 << (day - 1);
        if (mask & bit) != 0 {
            return None;
        }
        mask |= bit;
    }
    Some(mask)
}

fn parse_start_minutes(raw: &str) -> Option<i16> {
    let [h1, h2, b':', m1, m2] = raw.as_bytes() else {
        return None;
    };
    let hour = two_digits(*h1, *h2)?;
    let minute = two_digits(*m1, *m2)?;
    if hour > 23 || minute > 59 {
        return None;
    }
    Some(i16::from(hour) * 60 + i16::from(minute))
}

fn parse_end_minutes(raw: &str) -> Option<i16> {
    if raw == "24:00" {
        return Some(1440);
    }
    parse_start_minutes(raw)
}

fn two_digits(tens: u8, ones: u8) -> Option<u8> {
    if tens.is_ascii_digit() && ones.is_ascii_digit() {
        Some((tens - b'0') * 10 + (ones - b'0'))
    } else {
        None
    }
}

fn format_minutes(minutes: i16) -> String {
    format!("{:02}:{:02}", minutes / 60, minutes % 60)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn job_title_trims_allows_empty_and_rejects_too_long_or_control() {
        assert_eq!(
            validate_job_title("  Staff Engineer  ").unwrap(),
            "Staff Engineer"
        );
        assert_eq!(validate_job_title("   ").unwrap(), "");
        assert_eq!(validate_job_title("").unwrap(), "");
        assert_eq!(
            validate_job_title(&"x".repeat(120))
                .unwrap()
                .chars()
                .count(),
            120
        );
        assert!(validate_job_title(&"x".repeat(121)).is_err());
        assert!(validate_job_title("Lead\u{0007}Eng").is_err());
        assert!(validate_job_title("Lead\nEng").is_err());
    }

    #[test]
    fn working_hours_encodes_and_decodes_days_sorted_ascending() {
        let mut errors = Vec::new();
        let encoded = validate_working_hours(
            &WorkingHours {
                days: vec![5, 1, 3, 2, 4],
                start: "09:00".to_owned(),
                end: "17:30".to_owned(),
            },
            &mut errors,
        )
        .unwrap();
        assert!(errors.is_empty());
        assert_eq!(encoded.days_mask, 0b001_1111);
        assert_eq!(encoded.start_min, 540);
        assert_eq!(encoded.end_min, 1050);

        let decoded = decode_working_hours(
            Some(encoded.days_mask),
            Some(encoded.start_min),
            Some(encoded.end_min),
        )
        .unwrap();
        assert_eq!(decoded.days, vec![1, 2, 3, 4, 5]);
        assert_eq!(decoded.start, "09:00");
        assert_eq!(decoded.end, "17:30");

        let mut errors = Vec::new();
        let full_day = validate_working_hours(
            &WorkingHours {
                days: vec![7, 6],
                start: "00:00".to_owned(),
                end: "24:00".to_owned(),
            },
            &mut errors,
        )
        .unwrap();
        assert!(errors.is_empty());
        assert_eq!(full_day.start_min, 0);
        assert_eq!(full_day.end_min, 1440);
        let decoded = decode_working_hours(
            Some(full_day.days_mask),
            Some(full_day.start_min),
            Some(full_day.end_min),
        )
        .unwrap();
        assert_eq!(decoded.days, vec![6, 7]);
        assert_eq!(decoded.start, "00:00");
        assert_eq!(decoded.end, "24:00");
    }

    #[test]
    fn working_hours_reports_expected_field_errors() {
        let cases: Vec<(WorkingHours, &[&str])> = vec![
            (
                WorkingHours {
                    days: vec![1],
                    start: "9:00".to_owned(),
                    end: "17:00".to_owned(),
                },
                &["/workingHours/start"],
            ),
            (
                WorkingHours {
                    days: vec![1],
                    start: "24:00".to_owned(),
                    end: "24:00".to_owned(),
                },
                &["/workingHours/start"],
            ),
            (
                WorkingHours {
                    days: vec![1],
                    start: "09:60".to_owned(),
                    end: "17:00".to_owned(),
                },
                &["/workingHours/start"],
            ),
            (
                WorkingHours {
                    days: vec![1],
                    start: "09:00".to_owned(),
                    end: "24:01".to_owned(),
                },
                &["/workingHours/end"],
            ),
            (
                WorkingHours {
                    days: vec![1],
                    start: "17:00".to_owned(),
                    end: "09:00".to_owned(),
                },
                &["/workingHours/end"],
            ),
            (
                WorkingHours {
                    days: vec![1],
                    start: "09:00".to_owned(),
                    end: "09:00".to_owned(),
                },
                &["/workingHours/end"],
            ),
            (
                WorkingHours {
                    days: vec![],
                    start: "09:00".to_owned(),
                    end: "17:00".to_owned(),
                },
                &["/workingHours/days"],
            ),
            (
                WorkingHours {
                    days: vec![0],
                    start: "09:00".to_owned(),
                    end: "17:00".to_owned(),
                },
                &["/workingHours/days"],
            ),
            (
                WorkingHours {
                    days: vec![8],
                    start: "09:00".to_owned(),
                    end: "17:00".to_owned(),
                },
                &["/workingHours/days"],
            ),
            (
                WorkingHours {
                    days: vec![1, 1],
                    start: "09:00".to_owned(),
                    end: "17:00".to_owned(),
                },
                &["/workingHours/days"],
            ),
        ];

        for (wh, expected_fields) in cases {
            let mut errors = Vec::new();
            assert!(validate_working_hours(&wh, &mut errors).is_none());
            let got: Vec<&str> = errors.iter().map(|e| e.field.as_str()).collect();
            assert_eq!(got, expected_fields, "for {wh:?}");
        }
    }

    #[test]
    fn patch_validation_rejects_null_job_title_and_bad_time_zone() {
        let err = validate_profile_patch(UpdateMemberProfile {
            department_id: Some(Some("bad-uuid".to_owned())),
            job_title: Some(None),
            time_zone: Some(Some("asia/jakarta".to_owned())),
            working_hours: None,
        })
        .err()
        .unwrap();
        match err {
            ContactsError::Invalid(errors) => {
                let fields: Vec<&str> = errors.iter().map(|e| e.field.as_str()).collect();
                assert_eq!(fields, ["/departmentId", "/jobTitle", "/timeZone"]);
            }
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn patch_validation_rejects_display_strings_as_time_zones() {
        let err = validate_profile_patch(UpdateMemberProfile {
            time_zone: Some(Some("WIB (GMT+7)".to_owned())),
            ..UpdateMemberProfile::default()
        })
        .err()
        .unwrap();
        match err {
            ContactsError::Invalid(errors) => {
                let fields: Vec<&str> = errors.iter().map(|e| e.field.as_str()).collect();
                assert_eq!(fields, ["/timeZone"]);
            }
            other => panic!("expected Invalid, got {other:?}"),
        }
    }
}
