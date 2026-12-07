use std::collections::{BTreeSet, HashMap, HashSet};

use achilles_auth::OrgRole;
use achilles_meetings::MeetingKind;
use serde::Deserialize;
use sqlx::types::Uuid;

use super::{
    FixtureError, UserSpec, fail, parse_ref_uuid, parse_unique_uuid, validate_bounded_text,
};

const MAX_MEETING_TITLE_CHARS: usize = 200;
const MAX_MEETING_PARTICIPANTS: usize = 99;

#[derive(Debug, Clone)]
pub(in crate::seed_dev) struct MeetingSpec {
    pub id: Uuid,
    pub host_org_id: Uuid,
    pub host_id: Uuid,
    pub host_role: OrgRole,
    pub kind: MeetingKind,
    pub title: String,
    pub participants: Vec<(Uuid, OrgRole)>,
    pub roster: BTreeSet<(Uuid, Uuid, &'static str)>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RawMeeting {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub host_id: String,
    #[serde(default)]
    pub participant_ids: Vec<String>,
}

pub(super) fn validate_meetings(
    raw_meetings: &[RawMeeting],
    user_map: &HashMap<Uuid, &UserSpec>,
    seen_ids: &mut HashSet<Uuid>,
) -> Result<Vec<MeetingSpec>, FixtureError> {
    let mut meetings = Vec::with_capacity(raw_meetings.len());

    for (idx, m) in raw_meetings.iter().enumerate() {
        let prefix = format!("/{idx}");
        let id = parse_unique_uuid("meetings.json", &format!("{prefix}/id"), &m.id, seen_ids)?;
        let kind = match m.kind.as_str() {
            "scheduled" => MeetingKind::Scheduled,
            "instant" => MeetingKind::Instant,
            _ => {
                return fail(
                    "meetings.json",
                    &format!("{prefix}/kind"),
                    "must be scheduled or instant",
                );
            }
        };
        let title = validate_bounded_text(
            "meetings.json",
            &format!("{prefix}/title"),
            &m.title,
            1,
            MAX_MEETING_TITLE_CHARS,
            "title must be 1 to 200 characters",
        )?;
        let host_id = parse_ref_uuid("meetings.json", &format!("{prefix}/hostId"), &m.host_id)?;
        let Some(&host) = user_map.get(&host_id) else {
            return fail("meetings.json", &format!("{prefix}/hostId"), "unknown user");
        };
        if host.role == OrgRole::Guest {
            return fail(
                "meetings.json",
                &format!("{prefix}/hostId"),
                "host cannot be a guest",
            );
        }

        if m.participant_ids.len() > MAX_MEETING_PARTICIPANTS {
            return fail(
                "meetings.json",
                &format!("{prefix}/participantIds"),
                "too many participants",
            );
        }

        let mut seen_participants = HashSet::new();
        let mut participants = Vec::with_capacity(m.participant_ids.len());
        let mut roster = BTreeSet::new();
        roster.insert((host.org_id, host.id, "host"));

        for (p_idx, raw_pid) in m.participant_ids.iter().enumerate() {
            let ptr = format!("{prefix}/participantIds/{p_idx}");
            let pid = parse_ref_uuid("meetings.json", &ptr, raw_pid)?;
            if pid == host.id {
                return fail(
                    "meetings.json",
                    &ptr,
                    "host cannot also be in participantIds",
                );
            }
            if !seen_participants.insert(pid) {
                return fail("meetings.json", &ptr, "duplicate participant");
            }
            let Some(&participant) = user_map.get(&pid) else {
                return fail("meetings.json", &ptr, "unknown user");
            };
            if participant.org_id != host.org_id {
                return fail(
                    "meetings.json",
                    &ptr,
                    "participant must belong to the host organization",
                );
            }
            participants.push((participant.id, participant.role));
            roster.insert((participant.org_id, participant.id, "participant"));
        }

        meetings.push(MeetingSpec {
            id,
            host_org_id: host.org_id,
            host_id: host.id,
            host_role: host.role,
            kind,
            title,
            participants,
            roster,
        });
    }

    Ok(meetings)
}
