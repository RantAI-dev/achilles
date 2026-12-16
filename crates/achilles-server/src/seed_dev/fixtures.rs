//! Parsing and pre-database validation of `seed-dev` JSON fixtures.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt;
use std::fs;
use std::path::Path;

use achilles_auth::{OrgRole, email};
use achilles_contacts::profile::WorkingHours;
use serde::Deserialize;
use sqlx::types::Uuid;

#[path = "fixtures_calendar.rs"]
mod calendar;
#[path = "fixtures_chat.rs"]
mod chat;
#[path = "fixtures_meetings.rs"]
mod meetings;
#[path = "fixtures_room_media.rs"]
mod room_media;
#[path = "fixtures_validate.rs"]
mod validate;

pub(super) use calendar::{
    CalendarSettingsSpec, CalendarSpec, EventSpec, ExceptionSpec, HolidaySpec, RoomSpec,
};
use calendar::{RawCalendar, validate_calendar};
pub(super) use chat::{ChatMessageSpec, ConversationSpec};
use chat::{RawChat, validate_chat};
pub(super) use meetings::MeetingSpec;
use meetings::{RawMeeting, validate_meetings};
pub(super) use room_media::{RawRoomMedia, RoomMediaSpec, validate_room_media};
use validate::{
    resolve_profile_departments, validate_contacts, validate_departments, validate_groups,
    validate_managers, validate_owner_counts, validate_profile, validate_teams,
};

const MAX_ORG_NAME_CHARS: usize = 200;
const MAX_DISPLAY_NAME_CHARS: usize = 200;
const MAX_TEAM_NAME_CHARS: usize = 120;
const MAX_TEAM_DESCRIPTION_CHARS: usize = 500;
const MAX_DEPARTMENT_NAME_CHARS: usize = 120;
const MAX_GROUP_NAME_CHARS: usize = 120;
const MAX_GROUP_DESCRIPTION_CHARS: usize = 500;

#[derive(Debug, Clone)]
pub(super) struct FixtureError(String);

impl FixtureError {
    fn at(file: &str, pointer: &str, msg: &str) -> Self {
        Self(format!("{file} {pointer}: {msg}"))
    }
}

impl fmt::Display for FixtureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for FixtureError {}

fn fail<T>(file: &str, pointer: &str, msg: &str) -> Result<T, FixtureError> {
    Err(FixtureError::at(file, pointer, msg))
}

#[derive(Debug, Clone)]
pub(super) struct OrgSpec {
    pub id: Uuid,
    pub name: String,
}

#[derive(Debug, Clone)]
pub(super) struct UserSpec {
    pub id: Uuid,
    pub org_id: Uuid,
    pub display_name: String,
    pub email: String,
    pub email_normalized: String,
    pub role: OrgRole,
    pub manager_id: Option<Uuid>,
    /// Directory profile from `users.json`; `None` for guests and external users (W2-7).
    pub profile: Option<ProfileSpec>,
}

/// One fixture user's directory profile (`users.json` keys `role`, `departmentId`, `timeZone`,
/// `workHours`). The legacy `timezone` and `workingHours` keys are ignored.
#[derive(Debug, Clone)]
pub(super) struct ProfileSpec {
    pub department_id: Option<Uuid>,
    pub job_title: String,
    pub time_zone: Option<String>,
    pub work_hours: Option<WorkingHours>,
}

#[derive(Debug, Clone)]
pub(super) struct DepartmentSpec {
    pub id: Uuid,
    pub org_id: Uuid,
    pub name: String,
    pub parent_id: Option<Uuid>,
    pub head_id: Option<Uuid>,
}

#[derive(Debug, Clone)]
pub(super) struct GroupSpec {
    pub id: Uuid,
    pub org_id: Uuid,
    pub handle: String,
    pub name: String,
    pub description: String,
    pub member_ids: Vec<Uuid>,
    pub roster: BTreeSet<Uuid>,
}

#[derive(Debug, Clone)]
pub(super) struct TeamSpec {
    pub id: Uuid,
    pub org_id: Uuid,
    pub handle: String,
    pub name: String,
    pub description: String,
    pub lead_id: Uuid,
    pub member_ids: Vec<Uuid>,
    pub roster: BTreeSet<Uuid>,
    /// Whether the team gets its default Space at creation. A Rust-side seed choice, not
    /// a `teams.json` field: only the Engineering team below asks for one.
    pub auto_space: bool,
}

/// The one seed team created with a team Space (`Engineering` in `teams.json`).
pub(super) const AUTO_SPACE_TEAM_ID: &str = "abba459e-8f2d-5ac3-900c-5b961a21b6ff";

#[derive(Debug, Clone)]
pub(super) struct ContactSpec {
    pub requester_user_id: Uuid,
    pub requester_org_id: Uuid,
    pub requester_role: OrgRole,
    pub requester_email_normalized: String,
    pub recipient_user_id: Uuid,
    pub recipient_org_id: Uuid,
    pub recipient_role: OrgRole,
    pub recipient_email: String,
    pub recipient_email_normalized: String,
    pub requester_row_id: Uuid,
    pub recipient_row_id: Uuid,
}

#[derive(Debug, Clone)]
pub(super) struct ValidatedFixtures {
    pub orgs: Vec<OrgSpec>,
    pub users: Vec<UserSpec>,
    pub teams: Vec<TeamSpec>,
    pub contacts: Vec<ContactSpec>,
    pub departments: Vec<DepartmentSpec>,
    pub groups: Vec<GroupSpec>,
    pub conversations: Vec<ConversationSpec>,
    pub messages: Vec<ChatMessageSpec>,
    pub meetings: Vec<MeetingSpec>,
    pub calendar: Option<CalendarSpec>,
    pub room_media: Vec<RoomMediaSpec>,
    /// Photos listed in `room-media.json`, loaded or not. None load without `calendar.json`.
    pub room_media_requested: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawOrg {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawUser {
    id: String,
    name: String,
    email: String,
    org_role: String,
    manager_id: Option<String>,
    /// The job title (W2-7). Absent means an empty job title.
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    department_id: Option<String>,
    #[serde(default)]
    time_zone: Option<String>,
    #[serde(default)]
    work_hours: Option<RawWorkingHours>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RawWorkingHours {
    days: Vec<u8>,
    start: String,
    end: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTeam {
    id: String,
    name: String,
    handle: String,
    #[serde(default)]
    description: String,
    lead_id: String,
    #[serde(default)]
    member_ids: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawDepartment {
    id: String,
    name: String,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    head_id: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawGroup {
    id: String,
    handle: String,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    member_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawExternalOrg {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawExternalUser {
    id: String,
    org_id: String,
    name: String,
    email: String,
    org_role: String,
    manager_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawContact {
    requester_user_id: String,
    recipient_user_id: String,
    requester_row_id: String,
    recipient_row_id: String,
    status: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawExternal {
    organizations: Vec<RawExternalOrg>,
    users: Vec<RawExternalUser>,
    contacts: Vec<RawContact>,
}

struct UserSource {
    file: &'static str,
    pointer_prefix: String,
}

/// Reads and validates `org.json`, `users.json`, `teams.json`, `external.json`, `chat.json`,
/// `departments.json` and `user-groups.json` in `dir`.
pub(super) fn load(dir: &Path) -> Result<ValidatedFixtures, FixtureError> {
    let raw_org: RawOrg = read_json(dir, "org.json")?;
    let raw_users: Vec<RawUser> = read_json(dir, "users.json")?;
    let raw_teams: Vec<RawTeam> = read_json(dir, "teams.json")?;
    let raw_external: RawExternal = read_json(dir, "external.json")?;
    let raw_chat: RawChat = read_json(dir, "chat.json")?;
    let raw_departments: Vec<RawDepartment> = read_json(dir, "departments.json")?;
    let raw_groups: Vec<RawGroup> = read_json(dir, "user-groups.json")?;
    let raw_meetings: Vec<RawMeeting> =
        read_json_optional(dir, "meetings.json")?.unwrap_or_default();
    let raw_calendar: Option<RawCalendar> = read_json_optional(dir, "calendar.json")?;
    let raw_room_media: Option<RawRoomMedia> = read_json_optional(dir, "room-media.json")?;
    let mut validated = validate_all_with_calendar(
        raw_org,
        raw_users,
        raw_teams,
        raw_external,
        raw_chat,
        raw_departments,
        raw_groups,
        raw_meetings,
        raw_calendar,
    )?;
    if let Some(raw) = raw_room_media {
        validated.room_media_requested = raw.items.len();
        // Photos belong to calendar rooms: without calendar.json none load, and the run skips them.
        if validated.calendar.is_some() {
            validated.room_media = validate_room_media(dir, &raw, validated.calendar.as_ref())?;
        }
    }
    Ok(validated)
}

fn read_json<T: serde::de::DeserializeOwned>(dir: &Path, file: &str) -> Result<T, FixtureError> {
    let content = fs::read_to_string(dir.join(file))
        .map_err(|err| FixtureError(format!("{file}: cannot read fixture file: {err}")))?;
    serde_json::from_str(&content)
        .map_err(|err| FixtureError(format!("{file}: invalid JSON: {err}")))
}

fn read_json_optional<T: serde::de::DeserializeOwned>(
    dir: &Path,
    file: &str,
) -> Result<Option<T>, FixtureError> {
    let content = match fs::read_to_string(dir.join(file)) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(FixtureError(format!(
                "{file}: cannot read fixture file: {err}"
            )));
        }
    };
    serde_json::from_str(&content)
        .map(Some)
        .map_err(|err| FixtureError(format!("{file}: invalid JSON: {err}")))
}

/// Validates the base fixtures without the W2-7 directory files. The unit tests use this to keep
/// covering the pre-directory behaviour unchanged.
#[cfg(test)]
fn validate_raw(
    raw_org: RawOrg,
    raw_users: Vec<RawUser>,
    raw_teams: Vec<RawTeam>,
    raw_external: RawExternal,
    raw_chat: RawChat,
) -> Result<ValidatedFixtures, FixtureError> {
    validate_all(
        raw_org,
        raw_users,
        raw_teams,
        raw_external,
        raw_chat,
        Vec::new(),
        Vec::new(),
        Vec::new(),
    )
}

#[cfg(test)]
#[allow(
    clippy::too_many_arguments,
    reason = "validates all fixture files together"
)]
fn validate_all(
    raw_org: RawOrg,
    raw_users: Vec<RawUser>,
    raw_teams: Vec<RawTeam>,
    raw_external: RawExternal,
    raw_chat: RawChat,
    raw_departments: Vec<RawDepartment>,
    raw_groups: Vec<RawGroup>,
    raw_meetings: Vec<RawMeeting>,
) -> Result<ValidatedFixtures, FixtureError> {
    validate_all_with_calendar(
        raw_org,
        raw_users,
        raw_teams,
        raw_external,
        raw_chat,
        raw_departments,
        raw_groups,
        raw_meetings,
        None,
    )
}

#[allow(clippy::too_many_arguments, reason = "fixture loader")]
fn validate_all_with_calendar(
    raw_org: RawOrg,
    raw_users: Vec<RawUser>,
    raw_teams: Vec<RawTeam>,
    raw_external: RawExternal,
    raw_chat: RawChat,
    raw_departments: Vec<RawDepartment>,
    raw_groups: Vec<RawGroup>,
    raw_meetings: Vec<RawMeeting>,
    raw_calendar: Option<RawCalendar>,
) -> Result<ValidatedFixtures, FixtureError> {
    let mut seen_ids = HashSet::new();
    let orgs = validate_orgs(&raw_org, &raw_external.organizations, &mut seen_ids)?;
    let primary_org_id = orgs
        .first()
        .ok_or_else(|| FixtureError::at("org.json", "", "missing org"))?
        .id;
    let org_ids: HashSet<Uuid> = orgs.iter().map(|o| o.id).collect();

    let (users, sources) = validate_users(
        primary_org_id,
        &org_ids,
        &raw_users,
        &raw_external.users,
        &mut seen_ids,
    )?;
    validate_owner_counts(&orgs, &users)?;
    validate_managers(&users, &sources)?;

    let user_map: HashMap<Uuid, &UserSpec> = users.iter().map(|u| (u.id, u)).collect();
    let teams = validate_teams(primary_org_id, &raw_teams, &user_map, &mut seen_ids)?;
    let contacts = validate_contacts(&raw_external.contacts, &user_map, &mut seen_ids)?;
    let (conversations, messages) = validate_chat(&raw_chat, &user_map, &contacts, &mut seen_ids)?;
    let departments =
        validate_departments(primary_org_id, &raw_departments, &user_map, &mut seen_ids)?;
    resolve_profile_departments(&users, &sources, &departments)?;
    let groups = validate_groups(primary_org_id, &raw_groups, &user_map, &mut seen_ids)?;
    let meetings = validate_meetings(&raw_meetings, &user_map, &mut seen_ids)?;
    let calendar = raw_calendar
        .as_ref()
        .map(|raw| validate_calendar(primary_org_id, raw, &user_map, &teams, &mut seen_ids))
        .transpose()?;

    Ok(ValidatedFixtures {
        orgs,
        users,
        teams,
        contacts,
        departments,
        groups,
        conversations,
        messages,
        meetings,
        calendar,
        room_media: Vec::new(),
        room_media_requested: 0,
    })
}

fn validate_orgs(
    raw_org: &RawOrg,
    ext_orgs: &[RawExternalOrg],
    seen_ids: &mut HashSet<Uuid>,
) -> Result<Vec<OrgSpec>, FixtureError> {
    let mut orgs = Vec::with_capacity(1 + ext_orgs.len());
    let primary_id = parse_unique_uuid("org.json", "/id", &raw_org.id, seen_ids)?;
    let primary_name = validate_org_name("org.json", "/name", &raw_org.name)?;
    orgs.push(OrgSpec {
        id: primary_id,
        name: primary_name,
    });

    for (idx, ext) in ext_orgs.iter().enumerate() {
        let id = parse_unique_uuid(
            "external.json",
            &format!("/organizations/{idx}/id"),
            &ext.id,
            seen_ids,
        )?;
        let name = validate_org_name(
            "external.json",
            &format!("/organizations/{idx}/name"),
            &ext.name,
        )?;
        orgs.push(OrgSpec { id, name });
    }
    Ok(orgs)
}

fn validate_org_name(file: &str, pointer: &str, raw: &str) -> Result<String, FixtureError> {
    validate_bounded_text(
        file,
        pointer,
        raw,
        1,
        MAX_ORG_NAME_CHARS,
        "organization name must be 1 to 200 characters without control characters",
    )
}

fn validate_users(
    primary_org_id: Uuid,
    org_ids: &HashSet<Uuid>,
    raw_users: &[RawUser],
    ext_users: &[RawExternalUser],
    seen_ids: &mut HashSet<Uuid>,
) -> Result<(Vec<UserSpec>, Vec<UserSource>), FixtureError> {
    let mut users = Vec::with_capacity(raw_users.len() + ext_users.len());
    let mut sources = Vec::with_capacity(raw_users.len() + ext_users.len());
    let mut seen_emails = HashSet::new();

    for (idx, u) in raw_users.iter().enumerate() {
        let prefix = format!("/{idx}");
        let spec = validate_one_user(
            "users.json",
            &prefix,
            primary_org_id,
            (
                &u.id,
                &u.name,
                &u.email,
                &u.org_role,
                u.manager_id.as_deref(),
            ),
            RawProfileFields {
                job_title: u.role.as_deref(),
                department_id: u.department_id.as_deref(),
                time_zone: u.time_zone.as_deref(),
                work_hours: u.work_hours.as_ref(),
            },
            seen_ids,
            &mut seen_emails,
        )?;
        users.push(spec);
        sources.push(UserSource {
            file: "users.json",
            pointer_prefix: prefix,
        });
    }

    for (idx, u) in ext_users.iter().enumerate() {
        let prefix = format!("/users/{idx}");
        let org_id = parse_ref_uuid("external.json", &format!("{prefix}/orgId"), &u.org_id)?;
        if !org_ids.contains(&org_id) {
            return fail(
                "external.json",
                &format!("{prefix}/orgId"),
                "unknown organization",
            );
        }
        let spec = validate_one_user(
            "external.json",
            &prefix,
            org_id,
            (
                &u.id,
                &u.name,
                &u.email,
                &u.org_role,
                u.manager_id.as_deref(),
            ),
            RawProfileFields::default(),
            seen_ids,
            &mut seen_emails,
        )?;
        users.push(spec);
        sources.push(UserSource {
            file: "external.json",
            pointer_prefix: prefix,
        });
    }

    Ok((users, sources))
}

/// The `users.json` profile keys of one raw user; all `None` for external users.
#[derive(Clone, Copy, Default)]
pub(super) struct RawProfileFields<'a> {
    pub job_title: Option<&'a str>,
    pub department_id: Option<&'a str>,
    pub time_zone: Option<&'a str>,
    pub work_hours: Option<&'a RawWorkingHours>,
}

fn validate_one_user(
    file: &str,
    prefix: &str,
    org_id: Uuid,
    fields: (&str, &str, &str, &str, Option<&str>),
    profile_fields: RawProfileFields<'_>,
    seen_ids: &mut HashSet<Uuid>,
    seen_emails: &mut HashSet<String>,
) -> Result<UserSpec, FixtureError> {
    let (raw_id, raw_name, raw_email, raw_role, raw_manager_id) = fields;
    let id = parse_unique_uuid(file, &format!("{prefix}/id"), raw_id, seen_ids)?;
    let display_name = validate_bounded_text(
        file,
        &format!("{prefix}/name"),
        raw_name,
        1,
        MAX_DISPLAY_NAME_CHARS,
        "display name must be 1 to 200 characters without control characters",
    )?;
    let trimmed_email = raw_email.trim();
    let normalized = email::normalize(trimmed_email);
    if trimmed_email.chars().any(char::is_control) || !email::is_valid(&normalized) {
        return fail(file, &format!("{prefix}/email"), "invalid email address");
    }
    if !seen_emails.insert(normalized.clone()) {
        return fail(file, &format!("{prefix}/email"), "duplicate email address");
    }
    let role = raw_role.parse::<OrgRole>().map_err(|_| {
        FixtureError::at(
            file,
            &format!("{prefix}/orgRole"),
            "orgRole must be owner, admin, member, or guest",
        )
    })?;
    let manager_id = raw_manager_id
        .map(|raw| parse_ref_uuid(file, &format!("{prefix}/managerId"), raw))
        .transpose()?;
    if role == OrgRole::Guest && manager_id.is_some() {
        return fail(
            file,
            &format!("{prefix}/managerId"),
            "guests cannot have a manager",
        );
    }
    if manager_id == Some(id) {
        return fail(
            file,
            &format!("{prefix}/managerId"),
            "a user cannot be their own manager",
        );
    }
    // Profiles come from `users.json` only; guests never get one, whatever keys they carry.
    let profile = if role == OrgRole::Guest || file != "users.json" {
        None
    } else {
        Some(validate_profile(file, prefix, profile_fields)?)
    };
    Ok(UserSpec {
        id,
        org_id,
        display_name,
        email: trimmed_email.to_owned(),
        email_normalized: normalized,
        role,
        manager_id,
        profile,
    })
}

fn parse_ref_uuid(file: &str, pointer: &str, raw: &str) -> Result<Uuid, FixtureError> {
    let id = Uuid::parse_str(raw).map_err(|_| FixtureError::at(file, pointer, "invalid UUID"))?;
    if id.is_nil() {
        return fail(file, pointer, "UUID must not be nil");
    }
    Ok(id)
}

fn parse_unique_uuid(
    file: &str,
    pointer: &str,
    raw: &str,
    seen: &mut HashSet<Uuid>,
) -> Result<Uuid, FixtureError> {
    let id = parse_ref_uuid(file, pointer, raw)?;
    if !seen.insert(id) {
        return fail(file, pointer, "duplicate UUID");
    }
    Ok(id)
}

fn validate_bounded_text(
    file: &str,
    pointer: &str,
    raw: &str,
    min_chars: usize,
    max_chars: usize,
    msg: &str,
) -> Result<String, FixtureError> {
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count < min_chars || count > max_chars || trimmed.chars().any(char::is_control) {
        return fail(file, pointer, msg);
    }
    Ok(trimmed.to_owned())
}

#[cfg(test)]
#[path = "fixtures_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "fixtures_room_media_tests.rs"]
mod room_media_tests;

#[cfg(test)]
#[path = "fixtures_calendar_tests.rs"]
mod calendar_tests;
