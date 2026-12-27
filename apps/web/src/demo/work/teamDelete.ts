import type { DemoStore } from '../store';
import { getExtras as getContextExtras } from './contexts/common';
import { appendHistory, getExtras as getItemExtras } from './items/extras';

/**
 * Mirrors `crates/achilles-tasks/src/team_delete.rs::PgTeamWorkDetach`:
 * blocks team deletion with `team_has_open_requests` when any open request or
 * any current-revision step of an open request depends on the team; otherwise
 * detaches projects, tasks (with version bump, history, and `teamDetachedItems`),
 * finished requests/steps (with `teamDetachedRequests`), and team roster/settings/pins.
 */
export function detachTeamWork(
  store: DemoStore,
  orgId: string,
  teamId: string,
  actorUserId: string,
): { ok: true } | { ok: false; code: 'team_has_open_requests' } {
  const work = store.work.get(orgId);
  if (!work) return { ok: true };

  for (const req of work.requests.values()) {
    const reqOpen =
      req.decisionStatus === 'pending' ||
      req.decisionStatus === 'changes_requested' ||
      (req.decisionStatus === 'approved' &&
        req.fulfillmentStatus !== 'resolved' &&
        req.fulfillmentStatus !== 'cancelled');
    if (req.destinationTeamId === teamId && reqOpen) {
      return { ok: false, code: 'team_has_open_requests' };
    }
    if (req.decisionStatus === 'pending' || req.decisionStatus === 'changes_requested') {
      const hasStep = (req.steps ?? []).some(
        (step) => step.revision === req.revision && step.teamId === teamId,
      );
      if (hasStep) return { ok: false, code: 'team_has_open_requests' };
    }
  }

  const now = store.nowIso();

  for (const project of work.projects.values()) {
    if (project.ownerTeamId === teamId) {
      project.ownerTeamId = null;
      project.version += 1;
    }
  }

  const itemExtras = getItemExtras(work);
  for (const item of work.items.values()) {
    if (item.teamId === teamId) {
      item.teamId = null;
      work.teamDetachedItems.add(item.id);
      item.version += 1;
      item.updatedAt = now;
      appendHistory(
        itemExtras,
        item.id,
        { actorId: actorUserId, event: 'updated', version: item.version, reason: null, commentId: null },
        now,
      );
    }
  }

  for (const req of work.requests.values()) {
    let changed = false;
    if (req.destinationTeamId === teamId) {
      req.destinationTeamId = null;
      work.teamDetachedRequests.add(req.id);
      req.version += 1;
      req.updatedAt = now;
      changed = true;
    }
    for (const step of req.steps ?? []) {
      if (step.teamId === teamId) {
        step.teamId = null;
        changed = true;
      }
    }
    if (changed) work.requests.set(req.id, req);
  }

  for (const links of work.teamLinks.values()) {
    for (const [key, link] of links) {
      if (link.teamId === teamId) links.delete(key);
    }
  }
  const ctxExtras = getContextExtras(work);
  for (const [key, link] of ctxExtras.links) {
    if (link.teamId === teamId) ctxExtras.links.delete(key);
  }
  ctxExtras.settings.delete(teamId);
  const pinSuffix = `:${teamId}`;
  for (const key of [...ctxExtras.pins]) {
    if (key.endsWith(pinSuffix)) ctxExtras.pins.delete(key);
  }

  return { ok: true };
}
