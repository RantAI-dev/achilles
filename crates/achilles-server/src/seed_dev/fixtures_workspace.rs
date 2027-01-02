//! Seed-dev workspace fixtures: two Spaces and six assets with fixed UUIDs in the primary org.
//!
//! The `WorkspaceService` create methods mint random UUIDs, so a second seed-dev run could never
//! recognise its own rows. These fixtures therefore classify by fixed UUID like `classify_team`
//! (skip when present and equal, fail when different) and insert the fixed-UUID rows in
//! `begin_request` transactions, writing tuples and audit rows exactly as the service does. The
//! Engineering team Space is not seeded here: the team's own `auto_space` creates it through the
//! provisioner, and the team assets find it through `teams.default_space_id`.

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_perm::{PgTupleWriter, Subject, SubjectType};
use achilles_workspace::WorkspaceCaller;
use achilles_workspace::spaces::{
    DefaultAccess, SpaceIcon, SpaceMemberRole, SpaceState, SpaceVisibility,
};
use achilles_workspace::tuples::{asset_owner_tuples, space_tuples};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::fixtures::{TeamSpec, UserSpec, ValidatedFixtures};

/// The org owner (`Alex Morgan` in `users.json`).
const OWNER_USER_ID: &str = "94bcde57-5863-5a56-8dac-48bc39c90cef";
/// The org admin (`Chris Walker` in `users.json`).
const ADMIN_USER_ID: &str = "cfee272a-fb45-51e4-ae97-94771712ebae";
/// The Engineering lead (`Jordan Lee` in `users.json`).
const TEAM_LEAD_USER_ID: &str = "bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e";
/// A plain member (`Maya Patel` in `users.json`).
const MEMBER_USER_ID: &str = "784de967-6af3-5f40-9bb5-287dd2f528e8";
/// The `Engineering` team in `teams.json`, created with `auto_space: true`.
const TEAM_ID: &str = "abba459e-8f2d-5ac3-900c-5b961a21b6ff";

/// The classifiable plan of the workspace fixtures.
#[derive(Debug)]
pub(super) struct WorkspacePlan {
    pub spaces: Vec<SpaceAction>,
    pub assets: Vec<AssetAction>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SpaceAction {
    Create,
    Skip,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AssetAction {
    Create,
    Skip,
}

struct MemberSpec {
    user_id: Uuid,
    role: SpaceMemberRole,
    org_admin: bool,
}

struct SpaceSpec {
    id: Uuid,
    org_id: Uuid,
    name: &'static str,
    description: &'static str,
    visibility: SpaceVisibility,
    default_access: DefaultAccess,
    icon: SpaceIcon,
    team_id: Option<Uuid>,
    created_by: Uuid,
    members: Vec<MemberSpec>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AssetSpaceRef {
    MyDrive,
    Company,
    Private,
    Team,
}

struct AssetSpec {
    id: Uuid,
    org_id: Uuid,
    kind: AssetKind,
    title: &'static str,
    owner_id: Uuid,
    space: AssetSpaceRef,
}

struct Specs {
    spaces: Vec<SpaceSpec>,
    assets: Vec<AssetSpec>,
    team: TeamSpec,
    company_space: Uuid,
    private_space: Uuid,
}

fn fixed_uuid(text: &str) -> Result<Uuid, String> {
    Uuid::parse_str(text).map_err(|err| format!("invalid fixed workspace UUID {text}: {err}"))
}

fn user<'a>(fixtures: &'a ValidatedFixtures, id: &str) -> Result<&'a UserSpec, String> {
    let id = fixed_uuid(id)?;
    fixtures
        .users
        .iter()
        .find(|user| user.id == id)
        .ok_or_else(|| format!("workspace fixture user {id} is not in the fixtures"))
}

fn resolve_specs(fixtures: &ValidatedFixtures) -> Result<Specs, String> {
    let org = fixtures
        .orgs
        .first()
        .ok_or_else(|| "workspace fixtures need the primary organization".to_owned())?;
    let org_id = org.id;
    let owner = user(fixtures, OWNER_USER_ID)?;
    let admin = user(fixtures, ADMIN_USER_ID)?;
    let lead = user(fixtures, TEAM_LEAD_USER_ID)?;
    let member = user(fixtures, MEMBER_USER_ID)?;
    let team_id = fixed_uuid(TEAM_ID)?;
    let team = fixtures
        .teams
        .iter()
        .find(|team| team.id == team_id)
        .cloned()
        .ok_or_else(|| format!("workspace fixture team {team_id} is not in the fixtures"))?;

    // Fixed UUIDs, in seed order: the two Spaces first, then the six assets.
    let company_space = fixed_uuid("7a1e0000-0000-4000-8000-000000000001")?;
    let private_space = fixed_uuid("7a1e0000-0000-4000-8000-000000000002")?;
    let spaces = vec![
        SpaceSpec {
            id: company_space,
            org_id,
            name: "Company handbook",
            description: "Policies, rituals and references for everyone at RantAI.",
            visibility: SpaceVisibility::Company,
            default_access: DefaultAccess::View,
            icon: SpaceIcon::Book,
            team_id: None,
            created_by: owner.id,
            members: Vec::new(),
        },
        SpaceSpec {
            id: private_space,
            org_id,
            name: "Leadership",
            description: "Quarterly planning for the leadership team.",
            visibility: SpaceVisibility::Private,
            default_access: DefaultAccess::Edit,
            icon: SpaceIcon::Lock,
            team_id: None,
            created_by: owner.id,
            members: vec![
                MemberSpec {
                    user_id: owner.id,
                    role: SpaceMemberRole::Manager,
                    org_admin: true,
                },
                MemberSpec {
                    user_id: admin.id,
                    role: SpaceMemberRole::Member,
                    org_admin: true,
                },
            ],
        },
    ];
    let assets = vec![
        AssetSpec {
            id: fixed_uuid("7a1e0000-0000-4000-8000-000000000003")?,
            org_id,
            kind: AssetKind::Base,
            title: "Employee handbook entries",
            owner_id: owner.id,
            space: AssetSpaceRef::Company,
        },
        AssetSpec {
            id: fixed_uuid("7a1e0000-0000-4000-8000-000000000004")?,
            org_id,
            kind: AssetKind::Form,
            title: "2026 budget requests",
            owner_id: admin.id,
            space: AssetSpaceRef::Company,
        },
        AssetSpec {
            id: fixed_uuid("7a1e0000-0000-4000-8000-000000000005")?,
            org_id,
            kind: AssetKind::Base,
            title: "Platform architecture decisions",
            owner_id: lead.id,
            space: AssetSpaceRef::Team,
        },
        AssetSpec {
            id: fixed_uuid("7a1e0000-0000-4000-8000-000000000006")?,
            org_id,
            kind: AssetKind::Base,
            title: "Release tracker",
            owner_id: lead.id,
            space: AssetSpaceRef::Team,
        },
        AssetSpec {
            id: fixed_uuid("7a1e0000-0000-4000-8000-000000000007")?,
            org_id,
            kind: AssetKind::Base,
            title: "2027 strategy initiatives",
            owner_id: owner.id,
            space: AssetSpaceRef::Private,
        },
        AssetSpec {
            id: fixed_uuid("7a1e0000-0000-4000-8000-000000000008")?,
            org_id,
            kind: AssetKind::Form,
            title: "Q3 forecast responses",
            owner_id: member.id,
            space: AssetSpaceRef::MyDrive,
        },
    ];
    Ok(Specs {
        spaces,
        assets,
        team,
        company_space,
        private_space,
    })
}

fn asset_space_id(spec: &AssetSpec, specs: &Specs, team_space_id: Option<Uuid>) -> Option<Uuid> {
    match spec.space {
        AssetSpaceRef::MyDrive => None,
        AssetSpaceRef::Company => Some(specs.company_space),
        AssetSpaceRef::Private => Some(specs.private_space),
        AssetSpaceRef::Team => team_space_id,
    }
}

/// Classifies every workspace fixture against the database, read-only, like `classify_team`.
pub(super) async fn classify_workspace(
    conn: &mut PgConnection,
    fixtures: &ValidatedFixtures,
) -> Result<WorkspacePlan, String> {
    let specs = resolve_specs(fixtures)?;
    // `None` when the team row is missing: `create_teams` makes the team later in this run.
    let team_row: Option<Option<Uuid>> =
        sqlx::query_scalar("SELECT default_space_id FROM teams WHERE id = $1")
            .bind(specs.team.id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| err.to_string())?;
    if team_row == Some(None) {
        eprintln!(
            "seed-dev warning: team {} has no default Space yet, so its team Space assets are skipped",
            specs.team.name
        );
    }

    let mut spaces = Vec::with_capacity(specs.spaces.len());
    for spec in &specs.spaces {
        spaces.push(classify_space(conn, spec).await?);
    }
    let mut assets = Vec::with_capacity(specs.assets.len());
    for spec in &specs.assets {
        assets.push(classify_asset(conn, spec, &specs, team_row).await?);
    }
    Ok(WorkspacePlan { spaces, assets })
}

async fn classify_space(conn: &mut PgConnection, spec: &SpaceSpec) -> Result<SpaceAction, String> {
    let existing = sqlx::query_as::<
        _,
        (
            Uuid,
            String,
            String,
            String,
            String,
            Option<Uuid>,
            String,
            bool,
        ),
    >(
        "SELECT org_id, name, description, visibility, default_access, team_id, icon, \
         is_team_default FROM workspace_spaces WHERE id = $1",
    )
    .bind(spec.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some((org_id, name, description, visibility, default_access, team_id, icon, is_default)) =
        existing
    else {
        return Ok(SpaceAction::Create);
    };
    if org_id != spec.org_id
        || name != spec.name
        || description != spec.description
        || visibility != spec.visibility.as_str()
        || default_access != spec.default_access.as_str()
        || team_id != spec.team_id
        || icon != spec.icon.as_str()
        || is_default
    {
        return Err(format!(
            "conflict: workspace Space {} fields do not match fixture",
            spec.id
        ));
    }

    let stored: Vec<(Uuid, String, bool)> = sqlx::query_as(
        "SELECT user_id, role, org_admin FROM workspace_space_members \
         WHERE org_id = $1 AND space_id = $2 ORDER BY user_id ASC",
    )
    .bind(spec.org_id)
    .bind(spec.id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;
    let mut expected: Vec<(Uuid, &str, bool)> = spec
        .members
        .iter()
        .map(|member| (member.user_id, member.role.as_str(), member.org_admin))
        .collect();
    expected.sort_by_key(|(user_id, _, _)| *user_id);
    let matches = stored.len() == expected.len()
        && stored.iter().zip(expected.iter()).all(
            |((id, role, admin), (want_id, want_role, want_admin))| {
                id == want_id && role == want_role && admin == want_admin
            },
        );
    if !matches {
        return Err(format!(
            "conflict: workspace Space {} members do not match fixture",
            spec.id
        ));
    }
    Ok(SpaceAction::Skip)
}

/// Whether a team-Space asset must wait. A team row without a default Space was seeded before the
/// team had one, so its team assets cannot be written yet. A missing team row is made by
/// `create_teams` earlier in the same run, so its assets are created.
fn waits_for_team_space(spec: &AssetSpec, team_row: Option<Option<Uuid>>) -> bool {
    spec.space == AssetSpaceRef::Team && team_row == Some(None)
}

async fn classify_asset(
    conn: &mut PgConnection,
    spec: &AssetSpec,
    specs: &Specs,
    team_row: Option<Option<Uuid>>,
) -> Result<AssetAction, String> {
    if waits_for_team_space(spec, team_row) {
        return Ok(AssetAction::Skip);
    }
    let team_space_id = team_row.flatten();
    let existing = sqlx::query_as::<_, (Uuid, String, String, Uuid, Option<Uuid>)>(
        "SELECT org_id, kind, title, owner_id, space_id \
         FROM workspace_assets WHERE id = $1",
    )
    .bind(spec.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some((org_id, kind, title, owner_id, space_id)) = existing else {
        return Ok(AssetAction::Create);
    };
    if org_id != spec.org_id
        || kind != spec.kind.as_str()
        || title != spec.title
        || owner_id != spec.owner_id
        || space_id != asset_space_id(spec, specs, team_space_id)
    {
        return Err(format!(
            "conflict: workspace asset {} fields do not match fixture",
            spec.id
        ));
    }
    Ok(AssetAction::Skip)
}

/// Creates the missing workspace fixtures through the domain tuple and audit writers.
pub(super) async fn apply_workspace(
    pool: &PgPool,
    fixtures: &ValidatedFixtures,
    plan: &WorkspacePlan,
) -> Result<(), String> {
    let specs = resolve_specs(fixtures)?;
    let team_space_id: Option<Uuid> =
        sqlx::query_scalar("SELECT default_space_id FROM teams WHERE id = $1")
            .bind(specs.team.id)
            .fetch_optional(pool)
            .await
            .map_err(|err| err.to_string())?
            .flatten();

    for (spec, action) in specs.spaces.iter().zip(plan.spaces.iter()) {
        if *action == SpaceAction::Create {
            create_space(pool, fixtures, spec).await?;
        }
    }
    for (spec, action) in specs.assets.iter().zip(plan.assets.iter()) {
        if *action == AssetAction::Create {
            let space_id = asset_space_id(spec, &specs, team_space_id);
            if spec.space == AssetSpaceRef::Team && space_id.is_none() {
                return Err(format!(
                    "workspace asset {} needs the team Space of team {}",
                    spec.id, specs.team.id
                ));
            }
            create_asset(pool, fixtures, spec, space_id).await?;
        }
    }
    Ok(())
}

fn caller_of(spec_org_id: Uuid, user: &UserSpec) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user.id,
        org_id: spec_org_id,
        role: user.role,
        request_id: None,
    }
}

async fn create_space(
    pool: &PgPool,
    fixtures: &ValidatedFixtures,
    spec: &SpaceSpec,
) -> Result<(), String> {
    let creator = fixtures
        .users
        .iter()
        .find(|user| user.id == spec.created_by)
        .ok_or_else(|| format!("missing creator {} for Space {}", spec.created_by, spec.id))?;
    let caller = caller_of(spec.org_id, creator);
    let org = caller.org().map_err(|err| err.to_string())?;
    let ctx = caller.audit_context().map_err(|err| err.to_string())?;

    let mut tx = achilles_db::begin_request(pool)
        .await
        .map_err(|err| err.to_string())?;
    sqlx::query(
        "INSERT INTO workspace_spaces \
         (id, org_id, name, description, visibility, default_access, team_id, \
          is_team_default, icon, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8, $9)",
    )
    .bind(spec.id)
    .bind(spec.org_id)
    .bind(spec.name)
    .bind(spec.description)
    .bind(spec.visibility.as_str())
    .bind(spec.default_access.as_str())
    .bind(spec.team_id)
    .bind(spec.icon.as_str())
    .bind(spec.created_by)
    .execute(&mut *tx)
    .await
    .map_err(|err| err.to_string())?;
    for member in &spec.members {
        sqlx::query(
            "INSERT INTO workspace_space_members \
             (id, org_id, space_id, user_id, role, org_admin, added_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(Uuid::now_v7())
        .bind(spec.org_id)
        .bind(spec.id)
        .bind(member.user_id)
        .bind(member.role.as_str())
        .bind(member.org_admin)
        .bind(spec.created_by)
        .execute(&mut *tx)
        .await
        .map_err(|err| err.to_string())?;
    }
    let state = SpaceState {
        org_id: spec.org_id,
        space_id: spec.id,
        visibility: spec.visibility,
        default_access: spec.default_access,
        team_id: spec.team_id,
        members: spec
            .members
            .iter()
            .map(|member| achilles_workspace::spaces::SpaceMemberState {
                user_id: member.user_id,
                role: member.role,
                org_admin: member.org_admin,
            })
            .collect(),
    };
    PgTupleWriter::write(&mut tx, org, &ctx, &space_tuples(&state))
        .await
        .map_err(|err| err.to_string())?;
    caller
        .audit(
            &mut tx,
            "workspace.space_created",
            "space",
            spec.id,
            json!({ "visibility": spec.visibility.as_str(), "teamId": spec.team_id }),
        )
        .await
        .map_err(|err| err.to_string())?;
    tx.commit().await.map_err(|err| err.to_string())?;
    Ok(())
}

async fn create_asset(
    pool: &PgPool,
    fixtures: &ValidatedFixtures,
    spec: &AssetSpec,
    space_id: Option<Uuid>,
) -> Result<(), String> {
    let owner = fixtures
        .users
        .iter()
        .find(|user| user.id == spec.owner_id)
        .ok_or_else(|| format!("missing owner {} for asset {}", spec.owner_id, spec.id))?;
    let caller = caller_of(spec.org_id, owner);
    let org = caller.org().map_err(|err| err.to_string())?;
    let ctx = caller.audit_context().map_err(|err| err.to_string())?;
    let subject_type = if owner.role == OrgRole::Guest {
        SubjectType::Guest
    } else {
        SubjectType::User
    };
    let subject = Subject::new(subject_type, owner.id).map_err(|err| err.to_string())?;

    let mut tx = achilles_db::begin_request(pool)
        .await
        .map_err(|err| err.to_string())?;
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id, space_id) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(spec.id)
    .bind(spec.org_id)
    .bind(spec.kind.as_str())
    .bind(spec.title)
    .bind(spec.owner_id)
    .bind(space_id)
    .execute(&mut *tx)
    .await
    .map_err(|err| err.to_string())?;
    PgTupleWriter::write(
        &mut tx,
        org,
        &ctx,
        &asset_owner_tuples(spec.org_id, spec.id, &subject, space_id),
    )
    .await
    .map_err(|err| err.to_string())?;
    caller
        .audit(
            &mut tx,
            "workspace.asset_created",
            "asset",
            spec.id,
            json!({ "kind": spec.kind.as_str(), "spaceId": space_id }),
        )
        .await
        .map_err(|err| err.to_string())?;
    tx.commit().await.map_err(|err| err.to_string())?;
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn team_asset() -> AssetSpec {
        AssetSpec {
            id: Uuid::nil(),
            org_id: Uuid::nil(),
            kind: AssetKind::File,
            title: "Team handbook",
            owner_id: Uuid::nil(),
            space: AssetSpaceRef::Team,
        }
    }

    #[test]
    fn a_team_space_asset_waits_while_its_team_has_no_default_space() {
        assert!(waits_for_team_space(&team_asset(), Some(None)));
    }

    #[test]
    fn a_team_space_asset_is_written_once_its_team_has_a_default_space() {
        assert!(!waits_for_team_space(
            &team_asset(),
            Some(Some(Uuid::nil()))
        ));
    }

    #[test]
    fn a_team_space_asset_is_created_when_its_team_row_is_made_in_this_run() {
        assert!(!waits_for_team_space(&team_asset(), None));
    }

    #[test]
    fn an_asset_outside_the_team_space_never_waits() {
        let mut spec = team_asset();
        spec.space = AssetSpaceRef::Company;
        assert!(!waits_for_team_space(&spec, Some(None)));
    }
}
