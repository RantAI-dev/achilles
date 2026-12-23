//! Pure bookkeeping for the per-process revocation tailer: which `permission.revoked` rows map
//! to which recheck scope, how one page's scopes coalesce, and how far the `(tx_id, id)` cursor
//! may move. The SQL that reads the rows and the snapshot frontier lives in the server, which
//! feeds this module one ordered page at a time.
//!
//! The cursor crosses only rows whose `tx_id` is strictly below the page's frontier
//! (`pg_snapshot_xmin` of the snapshot that read the page), so a lower transaction committing
//! later is never skipped. Rows at or above the frontier are still acted on at once, and their
//! ids are remembered in `seen` until the cursor passes them, so each is acted on once.

use std::collections::HashSet;

use serde_json::Value;
use uuid::Uuid;

use crate::manager::RecheckScope;

/// How many already-acted-on rows above the cursor are remembered. When the set is full a row
/// is acted on again instead of being forgotten early: a recheck is idempotent, a skip is not.
const MAX_SEEN: usize = 10_000;

/// How many scopes the tailer may owe at once before the debt widens to `All`.
const MAX_OWED_SCOPES: usize = 1_000;

/// Bounds the tailer's owed set: over [`MAX_OWED_SCOPES`] scopes it becomes `{All}`,
/// because rechecking everything is cheaper than remembering everything.
#[must_use]
pub fn bound_owed(scopes: Vec<RecheckScope>) -> Vec<RecheckScope> {
    if scopes.len() > MAX_OWED_SCOPES {
        vec![RecheckScope::All]
    } else {
        scopes
    }
}

/// The scope one revocation row rechecks, and the organization it is scoped to.
///
/// The payload is the flat camelCase JSON `PgTupleWriter::delete` wrote. A payload that does
/// not parse falls back to the row's `org_id` with the widest scope, `Org`; an unknown subject
/// kind or object type does the same, because too wide is safe and too narrow is not. `None`
/// only when neither the payload nor the row names an organization: the caller logs and skips.
pub fn recheck_scope_for(row_org: Option<Uuid>, payload: &Value) -> Option<(Uuid, RecheckScope)> {
    let org = uuid_field(payload, "orgId").or(row_org)?;
    let widest = RecheckScope::Org { org_id: org };
    let scope = match (
        str_field(payload, "subjectKind"),
        str_field(payload, "objectType"),
    ) {
        (Some("principal"), Some("asset")) => match (
            uuid_field(payload, "subjectId"),
            uuid_field(payload, "objectId"),
        ) {
            (Some(user_id), Some(asset_id)) => RecheckScope::AssetUser { asset_id, user_id },
            _ => widest,
        },
        (Some("principal"), Some("team" | "group" | "space" | "org" | "conversation")) => {
            match uuid_field(payload, "subjectId") {
                Some(user_id) => RecheckScope::OrgUser {
                    org_id: org,
                    user_id,
                },
                None => widest,
            }
        }
        (Some("userset" | "object"), Some("asset")) => match uuid_field(payload, "objectId") {
            Some(asset_id) => RecheckScope::Asset { asset_id },
            None => widest,
        },
        _ => widest,
    };
    Some((org, scope))
}

fn str_field<'a>(payload: &'a Value, field: &str) -> Option<&'a str> {
    payload.get(field).and_then(Value::as_str)
}

fn uuid_field(payload: &Value, field: &str) -> Option<Uuid> {
    str_field(payload, field).and_then(|text| Uuid::parse_str(text).ok())
}

/// One `permission.revoked` row of a page, already mapped. `scope` is `None` for a row with no
/// organization anywhere, which the caller logged and skipped; the row still counts for the
/// cursor and the seen set, so it is not logged again on every poll.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevokedRow {
    pub tx_id: u64,
    pub id: Uuid,
    /// The organization the scope belongs to, for coalescing asset scopes under an org scope.
    pub org_id: Option<Uuid>,
    pub scope: Option<RecheckScope>,
}

/// What one page produced: the coalesced scopes to recheck now (with the organization
/// each belongs to, for merging with scopes the tailer already owes), and the page's
/// last row key, which is where the next page starts when this page was full.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PagePlan {
    pub scopes: Vec<RecheckScope>,
    pub scoped: Vec<(Option<Uuid>, RecheckScope)>,
    pub last: Option<(u64, Uuid)>,
}

/// The tailer's place in the outbox: the safe cursor both the next page and every later poll
/// resume from, plus the ids already acted on above it.
#[derive(Debug, Clone)]
pub struct RevocationProgress {
    cursor_tx: u64,
    cursor_id: Uuid,
    seen: HashSet<(u64, Uuid)>,
    seen_cap: usize,
}

impl RevocationProgress {
    /// At boot, strictly below the frontier read when the tailer started: a transaction
    /// still open then sits at or above the frontier, so its rows stay reachable and are
    /// acted on when it commits, while rows committed before that snapshot below the
    /// frontier are already past this cursor. (Sockets live from before the read are
    /// covered by the tailer's boot recheck, not by this cursor.)
    #[must_use]
    pub fn boot(frontier: u64) -> Self {
        Self {
            cursor_tx: frontier.saturating_sub(1),
            cursor_id: Uuid::from_u128(u128::MAX),
            seen: HashSet::new(),
            seen_cap: MAX_SEEN,
        }
    }

    /// The safe cursor: the next page reads rows strictly above it.
    #[must_use]
    pub const fn cursor(&self) -> (u64, Uuid) {
        (self.cursor_tx, self.cursor_id)
    }

    /// Folds one ordered page (ascending `(tx_id, id)`) into the progress and plans its
    /// rechecks. `page_started_at` is the key the page was read from: the cursor moves
    /// only when it equals the current cursor, across rows whose `tx_id` is strictly
    /// below the page's frontier. A later page of a drain never moves the cursor,
    /// because a lower transaction may have committed between pages with rows this
    /// page never saw; its acted-on rows go into `seen` instead, whatever their
    /// `tx_id`, so the next poll (which rereads from the cursor) does not act twice.
    /// `single_short_page` is set when the page started at the cursor and was not
    /// full, so the statement enumerated every row above the cursor in its snapshot:
    /// the cursor may then also move up to just below the frontier, which keeps an
    /// idle tailer from rescanning old rows.
    pub fn apply_page(
        &mut self,
        rows: &[RevokedRow],
        frontier: u64,
        page_started_at: (u64, Uuid),
        single_short_page: bool,
    ) -> PagePlan {
        let starts_at_cursor = page_started_at == self.cursor();
        let mut scoped: Vec<(Option<Uuid>, RecheckScope)> = Vec::new();
        let mut last = None;
        let mut in_safe_prefix = starts_at_cursor;
        for row in rows {
            let key = (row.tx_id, row.id);
            last = Some(key);
            let will_pass = in_safe_prefix && row.tx_id < frontier;
            if will_pass {
                self.cursor_tx = row.tx_id;
                self.cursor_id = row.id;
            } else {
                in_safe_prefix = false;
            }
            if self.seen.contains(&key) {
                continue;
            }
            if !will_pass && self.seen.len() < self.seen_cap {
                self.seen.insert(key);
            }
            if let Some(scope) = row.scope {
                scoped.push((row.org_id, scope));
            }
        }
        if single_short_page && starts_at_cursor {
            let idle = (frontier.saturating_sub(1), Uuid::from_u128(u128::MAX));
            if idle > self.cursor() {
                self.cursor_tx = idle.0;
                self.cursor_id = idle.1;
            }
        }
        let cursor = self.cursor();
        self.seen.retain(|key| *key > cursor);
        let scoped = coalesce_pairs(scoped);
        PagePlan {
            scopes: scoped.iter().map(|(_, scope)| *scope).collect(),
            scoped,
            last,
        }
    }
}

/// One scope per covering scope: duplicates collapse, and a wider scope drops the narrower
/// scopes of the same organization it covers — `All` covers every scope. Kept in
/// first-seen order. The tailer merges the scopes it already owes with a page's scopes
/// through this, so the pair travels beside each scope for the organization comparison.
pub fn coalesce_scopes(scopes: Vec<(Option<Uuid>, RecheckScope)>) -> Vec<RecheckScope> {
    coalesce_pairs(scopes)
        .into_iter()
        .map(|(_, scope)| scope)
        .collect()
}

fn coalesce_pairs(scopes: Vec<(Option<Uuid>, RecheckScope)>) -> Vec<(Option<Uuid>, RecheckScope)> {
    let mut kept: Vec<(Option<Uuid>, RecheckScope)> = Vec::new();
    for (org, scope) in scopes {
        if kept
            .iter()
            .any(|(_, kept_scope)| covers(*kept_scope, org, scope))
        {
            continue;
        }
        kept.retain(|(kept_org, kept_scope)| !covers(scope, *kept_org, *kept_scope));
        kept.push((org, scope));
    }
    kept
}

/// Whether rechecking `wider` also rechecks everything `narrower` covers. Asset scopes carry
/// no organization, so the row's organization travels beside each scope for this comparison.
fn covers(wider: RecheckScope, narrower_org: Option<Uuid>, narrower: RecheckScope) -> bool {
    match (wider, narrower) {
        (RecheckScope::All, _) => true,
        (RecheckScope::Org { org_id }, _) => narrower_org == Some(org_id),
        (
            RecheckScope::OrgUser { org_id, user_id },
            RecheckScope::AssetUser {
                user_id: narrower_user,
                ..
            },
        ) => narrower_org == Some(org_id) && user_id == narrower_user,
        (
            RecheckScope::Asset { asset_id },
            RecheckScope::AssetUser {
                asset_id: other, ..
            },
        ) => asset_id == other,
        (left, right) => left == right,
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod tests {
    use serde_json::json;

    use super::*;

    fn org(n: u128) -> Uuid {
        Uuid::from_u128(0x0a00_0000 + n)
    }

    fn user(n: u128) -> Uuid {
        Uuid::from_u128(0x0b00_0000 + n)
    }

    fn asset(n: u128) -> Uuid {
        Uuid::from_u128(0x0c00_0000 + n)
    }

    fn payload(
        org_id: Uuid,
        subject_kind: &str,
        object_type: &str,
        object_id: Uuid,
        subject_id: Uuid,
    ) -> Value {
        json!({
            "orgId": org_id.to_string(),
            "subjectKind": subject_kind,
            "objectType": object_type,
            "objectId": object_id.to_string(),
            "subjectId": subject_id.to_string(),
        })
    }

    #[test]
    fn principal_on_an_asset_maps_to_that_users_sockets_on_it() {
        let got = recheck_scope_for(
            None,
            &payload(org(1), "principal", "asset", asset(1), user(1)),
        );
        assert_eq!(
            got,
            Some((
                org(1),
                RecheckScope::AssetUser {
                    asset_id: asset(1),
                    user_id: user(1)
                }
            ))
        );
    }

    #[test]
    fn principal_on_a_grouping_object_maps_to_all_that_users_sockets_in_the_org() {
        for object_type in ["team", "group", "space", "org", "conversation"] {
            let got = recheck_scope_for(
                None,
                &payload(org(2), "principal", object_type, asset(2), user(2)),
            );
            assert_eq!(
                got,
                Some((
                    org(2),
                    RecheckScope::OrgUser {
                        org_id: org(2),
                        user_id: user(2)
                    }
                )),
                "{object_type}"
            );
        }
    }

    #[test]
    fn userset_and_object_on_an_asset_map_to_every_socket_on_it() {
        for kind in ["userset", "object"] {
            let got = recheck_scope_for(None, &payload(org(3), kind, "asset", asset(3), user(3)));
            assert_eq!(
                got,
                Some((org(3), RecheckScope::Asset { asset_id: asset(3) })),
                "{kind}"
            );
        }
    }

    #[test]
    fn userset_and_object_off_an_asset_map_to_the_whole_org() {
        for kind in ["userset", "object"] {
            let got = recheck_scope_for(None, &payload(org(4), kind, "space", asset(4), user(4)));
            assert_eq!(
                got,
                Some((org(4), RecheckScope::Org { org_id: org(4) })),
                "{kind}"
            );
        }
    }

    #[test]
    fn unknown_kinds_and_object_types_fall_back_to_the_whole_org() {
        for raw in [
            payload(org(5), "robot", "asset", asset(5), user(5)),
            payload(org(5), "principal", "blob", asset(5), user(5)),
            payload(org(5), "userset", "mystery", asset(5), user(5)),
        ] {
            assert_eq!(
                recheck_scope_for(None, &raw),
                Some((org(5), RecheckScope::Org { org_id: org(5) })),
                "{raw}"
            );
        }
    }

    #[test]
    fn an_unparseable_payload_uses_the_row_org_and_the_widest_scope() {
        assert_eq!(
            recheck_scope_for(Some(org(6)), &json!("not an object")),
            Some((org(6), RecheckScope::Org { org_id: org(6) }))
        );
        assert_eq!(
            recheck_scope_for(Some(org(6)), &json!({"orgId": "not-a-uuid"})),
            Some((org(6), RecheckScope::Org { org_id: org(6) }))
        );
        let bad_subject = json!({
            "orgId": org(6).to_string(), "subjectKind": "principal",
            "objectType": "asset", "objectId": asset(6).to_string(),
            "subjectId": "not-a-uuid",
        });
        assert_eq!(
            recheck_scope_for(None, &bad_subject),
            Some((org(6), RecheckScope::Org { org_id: org(6) }))
        );
        let bad_object = json!({
            "orgId": org(6).to_string(), "subjectKind": "userset",
            "objectType": "asset", "objectId": "not-a-uuid",
        });
        assert_eq!(
            recheck_scope_for(None, &bad_object),
            Some((org(6), RecheckScope::Org { org_id: org(6) }))
        );
    }

    #[test]
    fn a_payload_without_an_org_anywhere_is_skipped() {
        let raw = payload(org(7), "principal", "asset", asset(7), user(7));
        let mut no_org = raw.as_object().unwrap().clone();
        no_org.remove("orgId");
        assert_eq!(recheck_scope_for(None, &Value::Object(no_org)), None);
        assert_eq!(recheck_scope_for(None, &json!(42)), None);
    }

    #[test]
    fn the_row_org_supplies_the_org_when_the_payload_omits_it() {
        let raw = payload(org(8), "principal", "team", asset(8), user(8));
        let mut no_org = raw.as_object().unwrap().clone();
        no_org.remove("orgId");
        assert_eq!(
            recheck_scope_for(Some(org(9)), &Value::Object(no_org)),
            Some((
                org(9),
                RecheckScope::OrgUser {
                    org_id: org(9),
                    user_id: user(8)
                }
            ))
        );
    }

    fn row(tx: u64, n: u128, org_id: Option<Uuid>, scope: Option<RecheckScope>) -> RevokedRow {
        RevokedRow {
            tx_id: tx,
            id: Uuid::from_u128(0x1000 + n),
            org_id,
            scope,
        }
    }

    fn progress_at(cursor_tx: u64, seen_cap: usize) -> RevocationProgress {
        RevocationProgress {
            cursor_tx,
            cursor_id: Uuid::nil(),
            seen: HashSet::new(),
            seen_cap,
        }
    }

    #[test]
    fn boot_cursor_is_strictly_below_the_frontier() {
        assert_eq!(
            RevocationProgress::boot(100).cursor(),
            (99, Uuid::from_u128(u128::MAX))
        );
    }

    #[test]
    fn an_owed_set_over_the_bound_becomes_all_and_at_the_bound_stays() {
        let at_bound: Vec<RecheckScope> = (0..1_000)
            .map(|n| RecheckScope::Asset {
                asset_id: Uuid::from_u128(n),
            })
            .collect();
        assert_eq!(bound_owed(at_bound.clone()).len(), 1_000);
        let mut over = at_bound;
        over.push(RecheckScope::Asset {
            asset_id: Uuid::from_u128(1_000),
        });
        assert_eq!(bound_owed(over), vec![RecheckScope::All]);
    }

    #[test]
    fn the_all_scope_covers_every_other_scope_when_coalescing() {
        let got = coalesce_scopes(vec![
            (
                Some(org(1)),
                RecheckScope::OrgUser {
                    org_id: org(1),
                    user_id: user(1),
                },
            ),
            (None, RecheckScope::All),
            (Some(org(2)), RecheckScope::Asset { asset_id: asset(2) }),
        ]);
        assert_eq!(got, vec![RecheckScope::All]);
    }

    #[test]
    fn a_later_page_never_moves_the_cursor_past_a_row_it_never_saw() {
        // A (tx 10) is open while B (tx 11) commits four rows. Page 1 sees frontier 10.
        // A then commits during the rechecks, so page 2 (starting after B's second row)
        // sees frontier 12: moving the cursor there would skip A's row unread.
        let mut progress = RevocationProgress::boot(10);
        let b = |n: u128| {
            row(
                11,
                n,
                Some(org(1)),
                Some(RecheckScope::Asset { asset_id: asset(n) }),
            )
        };
        let a_row = row(
            10,
            99,
            Some(org(1)),
            Some(RecheckScope::Asset {
                asset_id: asset(99),
            }),
        );

        let page1 = progress.apply_page(&[b(1), b(2)], 10, progress.cursor(), false);
        assert_eq!(
            page1.scopes.len(),
            2,
            "B's rows act above the frontier: {page1:?}"
        );
        assert_eq!(
            progress.cursor(),
            (9, Uuid::from_u128(u128::MAX)),
            "the cursor cannot pass the open A"
        );

        let page2 = progress.apply_page(&[b(3), b(4)], 12, (11, b(2).id), false);
        assert_eq!(page2.scopes.len(), 2, "page 2's rows act too: {page2:?}");
        assert_eq!(
            progress.cursor(),
            (9, Uuid::from_u128(u128::MAX)),
            "page 2 did not start at the cursor, so it must not move it past A unread"
        );

        // The next poll rereads from the cursor: A acts once, B's rows do not repeat.
        let page3_rows = vec![a_row.clone(), b(1), b(2), b(3), b(4)];
        let page3 = progress.apply_page(&page3_rows, 12, progress.cursor(), false);
        assert_eq!(
            page3.scopes,
            vec![RecheckScope::Asset {
                asset_id: asset(99)
            }],
            "only A's row acts: {page3:?}"
        );
        assert_eq!(progress.cursor(), (11, b(4).id));
        assert!(progress.seen.is_empty(), "forgotten: {:?}", progress.seen);
    }

    #[test]
    fn the_cursor_crosses_only_the_safe_prefix_and_seen_rows_are_not_repeated() {
        let mut progress = progress_at(4, 10);
        let rows = vec![
            row(
                5,
                1,
                Some(org(1)),
                Some(RecheckScope::Asset { asset_id: asset(1) }),
            ),
            row(
                11,
                2,
                Some(org(1)),
                Some(RecheckScope::Org { org_id: org(1) }),
            ),
            row(
                12,
                3,
                Some(org(1)),
                Some(RecheckScope::Asset { asset_id: asset(3) }),
            ),
            row(
                20,
                4,
                Some(org(1)),
                Some(RecheckScope::OrgUser {
                    org_id: org(1),
                    user_id: user(4),
                }),
            ),
        ];
        let first = progress.apply_page(&rows, 12, progress.cursor(), false);
        assert_eq!(
            first.scopes,
            vec![RecheckScope::Org { org_id: org(1) }],
            "the org scope covers every narrower scope of the page: {first:?}"
        );
        assert_eq!(progress.cursor(), (11, rows[1].id));

        // The same page again above the cursor: nothing is acted on twice, and the
        // cursor still cannot pass the frontier.
        let again = progress.apply_page(&rows[2..], 12, progress.cursor(), false);
        assert!(again.scopes.is_empty(), "{again:?}");
        assert_eq!(progress.cursor(), (11, rows[1].id));

        // Once the frontier passes them the cursor crosses the remembered rows,
        // forgets them, and still does not repeat them.
        let passed = progress.apply_page(&rows[2..], 25, progress.cursor(), false);
        assert!(passed.scopes.is_empty(), "{passed:?}");
        assert_eq!(progress.cursor(), (20, rows[3].id));
        assert!(progress.seen.is_empty(), "forgotten: {:?}", progress.seen);
    }

    #[test]
    fn a_full_seen_set_acts_again_instead_of_skipping() {
        let mut progress = progress_at(0, 2);
        let rows: Vec<RevokedRow> = (1..=4u128)
            .map(|n| {
                row(
                    u64::try_from(n).unwrap_or(u64::MAX),
                    n,
                    Some(org(1)),
                    Some(RecheckScope::Asset { asset_id: asset(n) }),
                )
            })
            .collect();
        let first = progress.apply_page(&rows, 1, progress.cursor(), false);
        assert_eq!(first.scopes.len(), 4);
        assert_eq!(progress.seen.len(), 2);

        let second = progress.apply_page(&rows, 1, progress.cursor(), false);
        assert_eq!(
            second.scopes,
            vec![
                RecheckScope::Asset { asset_id: asset(3) },
                RecheckScope::Asset { asset_id: asset(4) },
            ],
            "only the two remembered rows are skipped; the rest act again"
        );
    }

    #[test]
    fn an_idle_single_short_page_moves_up_to_just_below_the_frontier() {
        let mut progress = progress_at(4, 10);
        let empty = progress.apply_page(&[], 12, progress.cursor(), true);
        assert!(empty.scopes.is_empty() && empty.last.is_none());
        assert_eq!(progress.cursor(), (11, Uuid::from_u128(u128::MAX)));

        // A later page of a drain proves nothing about the gap below its own start.
        let mut progress = progress_at(4, 10);
        progress.apply_page(&[], 12, progress.cursor(), false);
        assert_eq!(progress.cursor(), (4, Uuid::nil()));
    }

    #[test]
    fn duplicates_and_covered_scopes_coalesce_to_one_recheck() {
        let mut progress = progress_at(0, 10);
        let user_scope = RecheckScope::AssetUser {
            asset_id: asset(1),
            user_id: user(1),
        };
        let rows = vec![
            row(1, 1, Some(org(1)), Some(user_scope)),
            row(2, 2, Some(org(1)), Some(user_scope)),
            row(
                3,
                3,
                Some(org(1)),
                Some(RecheckScope::Asset { asset_id: asset(1) }),
            ),
            row(
                4,
                4,
                Some(org(1)),
                Some(RecheckScope::AssetUser {
                    asset_id: asset(2),
                    user_id: user(1),
                }),
            ),
        ];
        let plan = progress.apply_page(&rows, 100, progress.cursor(), false);
        assert_eq!(
            plan.scopes,
            vec![
                RecheckScope::Asset { asset_id: asset(1) },
                RecheckScope::AssetUser {
                    asset_id: asset(2),
                    user_id: user(1)
                },
            ]
        );
    }

    #[test]
    fn an_org_scope_covers_only_its_own_org() {
        let mut progress = progress_at(0, 10);
        let rows = vec![
            row(
                1,
                1,
                Some(org(1)),
                Some(RecheckScope::OrgUser {
                    org_id: org(1),
                    user_id: user(1),
                }),
            ),
            row(
                2,
                2,
                Some(org(1)),
                Some(RecheckScope::AssetUser {
                    asset_id: asset(1),
                    user_id: user(1),
                }),
            ),
            row(
                3,
                3,
                Some(org(2)),
                Some(RecheckScope::OrgUser {
                    org_id: org(2),
                    user_id: user(1),
                }),
            ),
            row(
                4,
                4,
                Some(org(1)),
                Some(RecheckScope::Org { org_id: org(1) }),
            ),
            row(
                5,
                5,
                Some(org(1)),
                Some(RecheckScope::Asset { asset_id: asset(9) }),
            ),
        ];
        let plan = progress.apply_page(&rows, 100, progress.cursor(), false);
        assert_eq!(
            plan.scopes,
            vec![
                RecheckScope::OrgUser {
                    org_id: org(2),
                    user_id: user(1)
                },
                RecheckScope::Org { org_id: org(1) },
            ]
        );
    }
}
