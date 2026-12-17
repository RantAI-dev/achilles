//! Revalidation (W4-3 PR B, plan items 17 and 18). Each member's access is checked again on an
//! interval, and on a recheck. The checks run inline on the room's task, so a round is applied
//! before the next frame is read: a frame never passes a member whose access has just gone. Each
//! check is bounded by the store timeout, so a slow access service cannot hold the room for long.

use std::future::poll_fn;
use std::sync::Arc;
use std::task::Poll;
use std::time::Duration;

use achilles_auth::SessionContext;
use tokio::sync::oneshot;
use uuid::Uuid;

use super::{Checked, Room};
use crate::access::{AccessCheck, AccessError, DocRole};
use crate::protocol::{CLOSE_FORBIDDEN, Close};
use crate::transport::BoxFuture;

impl Room {
    /// Checks every member once, on the interval.
    pub(crate) async fn start_revalidation(&mut self) {
        if self.members.is_empty() {
            return;
        }
        let targets = self.members.sessions(None);
        self.check_and_apply(targets).await;
    }

    /// Checks the members of `user` (every member for `None`), then replies on `done`.
    pub(crate) async fn start_checks(&mut self, user: Option<Uuid>, done: oneshot::Sender<()>) {
        let targets = self.members.sessions(user);
        self.check_and_apply(targets).await;
        let _ = done.send(());
    }

    async fn check_and_apply(&mut self, targets: Vec<(Uuid, SessionContext)>) {
        if targets.is_empty() {
            return;
        }
        let limit = self.shared.config.store_timeout;
        let asset_id = self.asset_id;
        let access = Arc::clone(&self.shared.access);
        let checks: Vec<BoxFuture<'static, Checked>> = targets
            .into_iter()
            .map(|(conn, session)| check_one(Arc::clone(&access), conn, session, asset_id, limit))
            .collect();
        let results = join_all(checks).await;
        self.apply_checks(results);
    }

    /// Applies a round's answers. A member whose access is gone, moved to another org, or dropped
    /// from editor is closed 4403; a member whose check was unavailable keeps its access.
    pub(crate) fn apply_checks(&mut self, results: Vec<Checked>) {
        let mut forbidden = Vec::new();
        for (conn, answer) in results {
            let org_id = self.org_id;
            let Some(member) = self.members.get_mut(&conn) else {
                continue;
            };
            match answer {
                Err(_) => {}
                Ok(None) => forbidden.push(conn),
                Ok(Some(access)) => {
                    if access.org_id != org_id
                        || (member.role == DocRole::Editor && access.role < DocRole::Editor)
                    {
                        forbidden.push(conn);
                    } else {
                        member.role = access.role;
                        member.display_name = access.display_name;
                    }
                }
            }
        }
        self.close_conns(forbidden, Close::coded(CLOSE_FORBIDDEN));
    }
}

/// One member's access check. A check that does not answer within `limit` is unavailable, which
/// keeps the member: a slow access service must not close every socket of the room.
fn check_one(
    access: Arc<dyn AccessCheck>,
    conn: Uuid,
    session: SessionContext,
    asset_id: Uuid,
    limit: Duration,
) -> BoxFuture<'static, Checked> {
    Box::pin(async move {
        let answer = match tokio::time::timeout(limit, access.document(&session, asset_id)).await {
            Ok(answer) => answer,
            Err(_) => Err(AccessError::Unavailable),
        };
        (conn, answer)
    })
}

/// Polls every check to completion and returns the answers in order. Stands in for `join_all`,
/// which the crate does not depend on.
async fn join_all(checks: Vec<BoxFuture<'static, Checked>>) -> Vec<Checked> {
    let mut slots: Vec<(Option<BoxFuture<'static, Checked>>, Option<Checked>)> = checks
        .into_iter()
        .map(|check| (Some(check), None))
        .collect();
    poll_fn(|cx| {
        let mut pending = false;
        for (check, answer) in &mut slots {
            if let Some(future) = check.as_mut() {
                match future.as_mut().poll(cx) {
                    Poll::Ready(value) => {
                        *answer = Some(value);
                        *check = None;
                    }
                    Poll::Pending => pending = true,
                }
            }
        }
        if pending {
            Poll::Pending
        } else {
            Poll::Ready(())
        }
    })
    .await;
    slots.into_iter().filter_map(|(_, answer)| answer).collect()
}
