use std::collections::{BTreeSet, HashMap, HashSet};

use achilles_auth::OrgRole;
use achilles_contacts::profile::{WorkingHours, validate_working_hours};
use achilles_contacts::teams::is_valid_handle;
use achilles_contacts::time_zones;
use sqlx::types::Uuid;

use super::{
    ContactSpec, DepartmentSpec, FixtureError, GroupSpec, MAX_DEPARTMENT_NAME_CHARS,
    MAX_GROUP_DESCRIPTION_CHARS, MAX_GROUP_NAME_CHARS, MAX_TEAM_DESCRIPTION_CHARS,
    MAX_TEAM_NAME_CHARS, OrgSpec, ProfileSpec, RawContact, RawDepartment, RawGroup,
    RawProfileFields, RawTeam, TeamSpec, UserSource, UserSpec, fail, parse_ref_uuid,
    parse_unique_uuid, validate_bounded_text,
};

pub(super) fn validate_owner_counts(
    orgs: &[OrgSpec],
    users: &[UserSpec],
) -> Result<(), FixtureError> {
    let mut counts: HashMap<Uuid, usize> = HashMap::with_capacity(orgs.len());
    for u in users {
        if u.role == OrgRole::Owner {
            *counts.entry(u.org_id).or_insert(0) += 1;
        }
    }
    for (idx, org) in orgs.iter().enumerate() {
        if counts.get(&org.id).copied().unwrap_or(0) != 1 {
            return if idx == 0 {
                fail(
                    "org.json",
                    "/id",
                    "organization must have exactly one owner",
                )
            } else {
                fail(
                    "external.json",
                    &format!("/organizations/{}/id", idx - 1),
                    "organization must have exactly one owner",
                )
            };
        }
    }
    Ok(())
}

pub(super) fn validate_managers(
    users: &[UserSpec],
    sources: &[UserSource],
) -> Result<(), FixtureError> {
    let by_id: HashMap<Uuid, &UserSpec> = users.iter().map(|u| (u.id, u)).collect();
    for (user, src) in users.iter().zip(sources.iter()) {
        let Some(mgr_id) = user.manager_id else {
            continue;
        };
        let ptr = format!("{}/managerId", src.pointer_prefix);
        let Some(mgr) = by_id.get(&mgr_id) else {
            return fail(src.file, &ptr, "unknown user");
        };
        if mgr.org_id != user.org_id {
            return fail(
                src.file,
                &ptr,
                "manager must belong to the same organization",
            );
        }
        if mgr.role == OrgRole::Guest {
            return fail(src.file, &ptr, "manager cannot be a guest");
        }
    }

    for (user, src) in users.iter().zip(sources.iter()) {
        let mut seen = HashSet::from([user.id]);
        let mut current = user.manager_id;
        while let Some(mgr_id) = current {
            if !seen.insert(mgr_id) {
                return fail(
                    src.file,
                    &format!("{}/managerId", src.pointer_prefix),
                    "reporting lines contain a cycle",
                );
            }
            current = by_id.get(&mgr_id).and_then(|u| u.manager_id);
        }
    }
    Ok(())
}

pub(super) fn validate_teams(
    org_id: Uuid,
    raw_teams: &[RawTeam],
    user_map: &HashMap<Uuid, &UserSpec>,
    seen_ids: &mut HashSet<Uuid>,
) -> Result<Vec<TeamSpec>, FixtureError> {
    let mut teams = Vec::with_capacity(raw_teams.len());
    let mut seen_handles = HashSet::new();

    for (idx, t) in raw_teams.iter().enumerate() {
        let id = parse_unique_uuid("teams.json", &format!("/{idx}/id"), &t.id, seen_ids)?;
        if !is_valid_handle(&t.handle) {
            return fail(
                "teams.json",
                &format!("/{idx}/handle"),
                "invalid team handle",
            );
        }
        if !seen_handles.insert((org_id, t.handle.clone())) {
            return fail(
                "teams.json",
                &format!("/{idx}/handle"),
                "duplicate team handle in organization",
            );
        }
        let name = validate_bounded_text(
            "teams.json",
            &format!("/{idx}/name"),
            &t.name,
            1,
            MAX_TEAM_NAME_CHARS,
            "team name must be 1 to 120 characters without control characters",
        )?;
        let description = validate_bounded_text(
            "teams.json",
            &format!("/{idx}/description"),
            &t.description,
            0,
            MAX_TEAM_DESCRIPTION_CHARS,
            "team description must be at most 500 characters without control characters",
        )?;

        let lead_id =
            validate_team_member(&format!("/{idx}/leadId"), org_id, &t.lead_id, user_map)?;
        let mut member_ids = Vec::with_capacity(t.member_ids.len());
        let mut roster = BTreeSet::from([lead_id]);
        for (m_idx, raw_member) in t.member_ids.iter().enumerate() {
            let member_id = validate_team_member(
                &format!("/{idx}/memberIds/{m_idx}"),
                org_id,
                raw_member,
                user_map,
            )?;
            member_ids.push(member_id);
            roster.insert(member_id);
        }

        teams.push(TeamSpec {
            id,
            org_id,
            handle: t.handle.clone(),
            name,
            description,
            lead_id,
            member_ids,
            roster,
            auto_space: id.to_string() == super::AUTO_SPACE_TEAM_ID,
        });
    }
    Ok(teams)
}

fn validate_team_member(
    pointer: &str,
    org_id: Uuid,
    raw: &str,
    user_map: &HashMap<Uuid, &UserSpec>,
) -> Result<Uuid, FixtureError> {
    let user_id = parse_ref_uuid("teams.json", pointer, raw)?;
    let Some(user) = user_map.get(&user_id) else {
        return fail("teams.json", pointer, "unknown user");
    };
    if user.org_id != org_id {
        return fail(
            "teams.json",
            pointer,
            "user must belong to the team's organization",
        );
    }
    if user.role == OrgRole::Guest {
        return fail(
            "teams.json",
            pointer,
            "guest cannot be a team lead or member",
        );
    }
    Ok(user_id)
}

pub(super) fn validate_contacts(
    raw_contacts: &[RawContact],
    user_map: &HashMap<Uuid, &UserSpec>,
    seen_ids: &mut HashSet<Uuid>,
) -> Result<Vec<ContactSpec>, FixtureError> {
    let mut contacts = Vec::with_capacity(raw_contacts.len());
    let mut seen_pairs = HashSet::new();

    for (idx, c) in raw_contacts.iter().enumerate() {
        let prefix = format!("/contacts/{idx}");
        if c.status != "accepted" {
            return fail(
                "external.json",
                &format!("{prefix}/status"),
                "contact status must be accepted",
            );
        }
        let requester_row_id = parse_unique_uuid(
            "external.json",
            &format!("{prefix}/requesterRowId"),
            &c.requester_row_id,
            seen_ids,
        )?;
        let recipient_row_id = parse_unique_uuid(
            "external.json",
            &format!("{prefix}/recipientRowId"),
            &c.recipient_row_id,
            seen_ids,
        )?;
        let requester = validate_contact_user(
            &format!("{prefix}/requesterUserId"),
            &c.requester_user_id,
            user_map,
        )?;
        let recipient = validate_contact_user(
            &format!("{prefix}/recipientUserId"),
            &c.recipient_user_id,
            user_map,
        )?;

        if requester.id == recipient.id {
            return fail(
                "external.json",
                &format!("{prefix}/recipientUserId"),
                "contact users must be different",
            );
        }
        if requester.org_id == recipient.org_id {
            return fail(
                "external.json",
                &format!("{prefix}/recipientUserId"),
                "external contact users must belong to different organizations",
            );
        }
        let pair = if requester.id < recipient.id {
            (requester.id, recipient.id)
        } else {
            (recipient.id, requester.id)
        };
        if !seen_pairs.insert(pair) {
            return fail(
                "external.json",
                &prefix,
                "duplicate contact connection between users",
            );
        }

        contacts.push(ContactSpec {
            requester_user_id: requester.id,
            requester_org_id: requester.org_id,
            requester_role: requester.role,
            requester_email_normalized: requester.email_normalized.clone(),
            recipient_user_id: recipient.id,
            recipient_org_id: recipient.org_id,
            recipient_role: recipient.role,
            recipient_email: recipient.email.clone(),
            recipient_email_normalized: recipient.email_normalized.clone(),
            requester_row_id,
            recipient_row_id,
        });
    }
    Ok(contacts)
}

fn validate_contact_user<'a>(
    pointer: &str,
    raw: &str,
    user_map: &'a HashMap<Uuid, &'a UserSpec>,
) -> Result<&'a UserSpec, FixtureError> {
    let id = parse_ref_uuid("external.json", pointer, raw)?;
    let Some(user) = user_map.get(&id) else {
        return fail("external.json", pointer, "unknown user");
    };
    if user.role == OrgRole::Guest {
        return fail(
            "external.json",
            pointer,
            "guest cannot have external contacts",
        );
    }
    Ok(user)
}

/// Parses one `users.json` user's profile keys with the same rules the API enforces.
pub(super) fn validate_profile(
    file: &str,
    prefix: &str,
    fields: RawProfileFields<'_>,
) -> Result<ProfileSpec, FixtureError> {
    let job_title = match fields.job_title {
        Some(raw) => validate_bounded_text(
            file,
            &format!("{prefix}/role"),
            raw,
            0,
            achilles_contacts::profile::MAX_JOB_TITLE_LEN,
            "job title must be at most 120 characters without control characters",
        )?,
        None => String::new(),
    };
    let department_id = fields
        .department_id
        .map(|raw| parse_ref_uuid(file, &format!("{prefix}/departmentId"), raw))
        .transpose()?;
    let time_zone = match fields.time_zone {
        Some(tz) if !time_zones::is_valid(tz) => {
            return fail(
                file,
                &format!("{prefix}/timeZone"),
                "unknown IANA time zone",
            );
        }
        other => other.map(str::to_owned),
    };
    let work_hours = match fields.work_hours {
        Some(raw) => {
            let wh = WorkingHours {
                days: raw.days.clone(),
                start: raw.start.clone(),
                end: raw.end.clone(),
            };
            let mut errors = Vec::new();
            if validate_working_hours(&wh, &mut errors).is_none() {
                return fail(
                    file,
                    &format!("{prefix}/workHours"),
                    "invalid working hours",
                );
            }
            Some(wh)
        }
        None => None,
    };
    Ok(ProfileSpec {
        department_id,
        job_title,
        time_zone,
        work_hours,
    })
}

/// A profile's `departmentId` must name a department from `departments.json` (which may be created
/// in the same seed run).
pub(super) fn resolve_profile_departments(
    users: &[UserSpec],
    sources: &[UserSource],
    departments: &[DepartmentSpec],
) -> Result<(), FixtureError> {
    let ids: HashSet<Uuid> = departments.iter().map(|d| d.id).collect();
    for (user, src) in users.iter().zip(sources.iter()) {
        let Some(dept_id) = user.profile.as_ref().and_then(|p| p.department_id) else {
            continue;
        };
        if !ids.contains(&dept_id) {
            return fail(
                src.file,
                &format!("{}/departmentId", src.pointer_prefix),
                "unknown department",
            );
        }
    }
    Ok(())
}

/// Validates `departments.json`: parents before children, heads are local non-guests, and sibling
/// names (a root counts as a child of `NULL`) are unique.
pub(super) fn validate_departments(
    org_id: Uuid,
    raw: &[RawDepartment],
    user_map: &HashMap<Uuid, &UserSpec>,
    seen_ids: &mut HashSet<Uuid>,
) -> Result<Vec<DepartmentSpec>, FixtureError> {
    let mut departments = Vec::with_capacity(raw.len());
    let mut placed: HashSet<Uuid> = HashSet::new();
    let mut sibling_names: HashSet<(Option<Uuid>, String)> = HashSet::new();

    for (idx, d) in raw.iter().enumerate() {
        let id = parse_unique_uuid("departments.json", &format!("/{idx}/id"), &d.id, seen_ids)?;
        let name = validate_bounded_text(
            "departments.json",
            &format!("/{idx}/name"),
            &d.name,
            1,
            MAX_DEPARTMENT_NAME_CHARS,
            "department name must be 1 to 120 characters without control characters",
        )?;
        let parent_id = d
            .parent_id
            .as_deref()
            .map(|raw| parse_ref_uuid("departments.json", &format!("/{idx}/parentId"), raw))
            .transpose()?;
        if parent_id.is_some_and(|pid| !placed.contains(&pid)) {
            return fail(
                "departments.json",
                &format!("/{idx}/parentId"),
                "parent department must appear before its children",
            );
        }
        let head_id = d
            .head_id
            .as_deref()
            .map(|raw| {
                validate_directory_user(
                    "departments.json",
                    &format!("/{idx}/headId"),
                    org_id,
                    raw,
                    user_map,
                    "guest cannot head a department",
                )
            })
            .transpose()?;
        if !sibling_names.insert((parent_id, name.clone())) {
            return fail(
                "departments.json",
                &format!("/{idx}/name"),
                "duplicate department name under the same parent",
            );
        }
        placed.insert(id);
        departments.push(DepartmentSpec {
            id,
            org_id,
            name,
            parent_id,
            head_id,
        });
    }
    Ok(departments)
}

/// Validates `user-groups.json` with the same handle, name and description rules as `teams.json`.
pub(super) fn validate_groups(
    org_id: Uuid,
    raw: &[RawGroup],
    user_map: &HashMap<Uuid, &UserSpec>,
    seen_ids: &mut HashSet<Uuid>,
) -> Result<Vec<GroupSpec>, FixtureError> {
    let mut groups = Vec::with_capacity(raw.len());
    let mut seen_handles = HashSet::new();

    for (idx, g) in raw.iter().enumerate() {
        let id = parse_unique_uuid("user-groups.json", &format!("/{idx}/id"), &g.id, seen_ids)?;
        if !is_valid_handle(&g.handle) {
            return fail(
                "user-groups.json",
                &format!("/{idx}/handle"),
                "invalid user group handle",
            );
        }
        if !seen_handles.insert((org_id, g.handle.clone())) {
            return fail(
                "user-groups.json",
                &format!("/{idx}/handle"),
                "duplicate user group handle in organization",
            );
        }
        let name = validate_bounded_text(
            "user-groups.json",
            &format!("/{idx}/name"),
            &g.name,
            1,
            MAX_GROUP_NAME_CHARS,
            "user group name must be 1 to 120 characters without control characters",
        )?;
        let description = validate_bounded_text(
            "user-groups.json",
            &format!("/{idx}/description"),
            &g.description,
            0,
            MAX_GROUP_DESCRIPTION_CHARS,
            "user group description must be at most 500 characters without control characters",
        )?;

        let mut member_ids = Vec::with_capacity(g.member_ids.len());
        let mut roster = BTreeSet::new();
        for (m_idx, raw_member) in g.member_ids.iter().enumerate() {
            let member_id = validate_directory_user(
                "user-groups.json",
                &format!("/{idx}/memberIds/{m_idx}"),
                org_id,
                raw_member,
                user_map,
                "guest cannot be a group member",
            )?;
            if !roster.insert(member_id) {
                return fail(
                    "user-groups.json",
                    &format!("/{idx}/memberIds/{m_idx}"),
                    "duplicate group member",
                );
            }
            member_ids.push(member_id);
        }

        groups.push(GroupSpec {
            id,
            org_id,
            handle: g.handle.clone(),
            name,
            description,
            member_ids,
            roster,
        });
    }
    Ok(groups)
}

/// A department head or group member: a known user of the fixture organization who is not a guest.
fn validate_directory_user(
    file: &str,
    pointer: &str,
    org_id: Uuid,
    raw: &str,
    user_map: &HashMap<Uuid, &UserSpec>,
    guest_message: &str,
) -> Result<Uuid, FixtureError> {
    let id = parse_ref_uuid(file, pointer, raw)?;
    let Some(user) = user_map.get(&id) else {
        return fail(file, pointer, "unknown user");
    };
    if user.org_id != org_id {
        return fail(file, pointer, "user must belong to the organization");
    }
    if user.role == OrgRole::Guest {
        return fail(file, pointer, guest_message);
    }
    Ok(id)
}
