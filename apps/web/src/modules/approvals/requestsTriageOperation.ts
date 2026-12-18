import { canViewProject } from '../../lib/permissions';
import { addDaysIso, WORKSPACE_TODAY_ISO } from '../../lib/taskDates';
import { nowTimeStr } from '../../store/helpers';
import {
  canTriageRequest,
  canViewTaskForUser,
  findTaskForRequest,
} from './requestsModel';
import {
  entry,
  fail,
  getRecord,
  guardWrite,
  readReceipt,
  remember,
  reporterName,
  saveRecord,
  validateDestinationProject,
  withHistory,
} from './requestsOperationSupport';
import type {
  RequestOperationResult,
  RequestsHost,
  RequestsOperations,
} from './requestsTypes';

export function createTriageOperation(host: RequestsHost) {
  const store = host.store;

  const triage: RequestsOperations['triage'] = (requestId, action, payload, receiptKey) => {
    const denied = guardWrite(host);
    if (denied) return denied;
    const record = getRecord(store, requestId);
    if (!record || record.approvalId || record.service !== 'work') {
      return fail('This request is not in a team intake queue.');
    }
    const key = receiptKey ?? `${requestId}:triage:${action}:v${record.version}`;
    const replay = readReceipt(store, key);
    if (replay) return replay;
    if (record.decision !== 'pending') {
      return fail('This request already has a final decision.');
    }
    if (!canTriageRequest(host.actor, record, host.teams, host.projects)) {
      return fail('Only an authorized reviewer can decide this request.');
    }

    const reason = payload.reason?.trim() || '';
    const actorName = host.actor.name;

    if (action === 'accept') {
      const projectId = payload.projectId ?? record.projectId ?? null;
      const projectError = validateDestinationProject(host, projectId);
      if (projectError) return fail(projectError);
      const project = projectId
        ? host.projects.find((p) => p.id === projectId)
        : undefined;
      const assignee =
        host.users.find(
          (u) => u.id === payload.assigneeId && u.orgRole !== 'guest'
        ) ?? host.users.find((u) => u.id === record.assigneeId && u.orgRole !== 'guest');
      if (!assignee) return fail('Choose an active assignee for the work item.');
      if (project && !canViewProject(assignee, project, host.teams)) {
        return fail('That assignee cannot access the destination project.');
      }
      const priority = payload.priority ?? record.priority ?? 'medium';
      const existing =
        findTaskForRequest(host.tasks, record.id) ??
        (record.resultItemId
          ? host.tasks.find((t) => t.id === record.resultItemId)
          : undefined);
      if (existing) {
        saveRecord(store, {
          ...record,
          decision: 'accepted',
          resultItemId: existing.id,
          assigneeId: assignee.id,
          priority,
          projectId,
          reviewRequest: null,
        });
        const result: RequestOperationResult = {
          ok: true,
          requestId,
          resultItemId: existing.id,
          replayed: true,
        };
        remember(store, key, result);
        return result;
      }
      const taskId = host.addTask({
        teamId: record.teamId ?? undefined,
        title: record.title,
        projectId: projectId ?? undefined,
        assigneeId: assignee.id,
        reporterId: record.reporterId,
        priority,
        status: 'todo',
        issueType: 'task',
        startDate: WORKSPACE_TODAY_ISO,
        dueDate: addDaysIso(WORKSPACE_TODAY_ISO, 3),
        labels: ['request', record.code],
        sourceType: 'personal',
        sourceLabel: 'Requests',
        sourceModule: 'approvals',
        sourceEntityId: record.id,
        notes: record.summary,
      });
      if (!taskId) {
        return fail('Could not create the work item. Check the destination project.');
      }
      saveRecord(store, {
        ...withHistory(
          record,
          host.actorId,
          'accepted',
          `Accepted by ${actorName} · Assigned to ${assignee.name}`
        ),
        decision: 'accepted',
        resultItemId: taskId,
        assigneeId: assignee.id,
        priority,
        projectId,
        reviewRequest: null,
      });
      if (record.reporterId !== host.actorId) {
        host.notify({
          recipientId: record.reporterId,
          kind: 'approval',
          actorId: host.actorId,
          target: { type: 'task', id: taskId, parentId: null },
          preview: `${record.code} accepted by ${actorName} · Assigned to ${assignee.name}`,
        });
      }
      const result: RequestOperationResult = { ok: true, requestId, resultItemId: taskId };
      remember(store, key, result);
      host.showToast(
        `Accepted ${record.code}`,
        `One work item assigned to ${assignee.name}.`,
        'success'
      );
      return result;
    }

    if (action === 'decline') {
      if (!reason) return fail('Add a reason for declining this request.');
      saveRecord(store, {
        ...withHistory(record, host.actorId, 'declined', `Declined: ${reason}`),
        decision: 'declined',
        reason,
        reviewRequest: null,
      });
      const result: RequestOperationResult = { ok: true, requestId };
      remember(store, key, result);
      host.showToast(`Declined ${record.code}`, 'No work item was created.', 'info');
      return result;
    }

    if (action === 'duplicate') {
      if (!payload.duplicateOfId) return fail('Choose the existing work item.');
      const target = host.tasks.find((t) => t.id === payload.duplicateOfId);
      if (
        !target ||
        !canViewTaskForUser(host.actor, target, host.projects, host.teams)
      ) {
        return fail('Choose an accessible existing work item.');
      }
      saveRecord(store, {
        ...withHistory(
          record,
          host.actorId,
          'duplicate',
          `Marked duplicate of ${target.key ?? target.title}`
        ),
        decision: 'duplicate',
        duplicateOfId: target.id,
        reason: reason || `Duplicate of ${target.key ?? target.title}`,
        reviewRequest: null,
      });
      if (record.reporterId !== host.actorId) {
        const reporter = host.users.find((u) => u.id === record.reporterId);
        if (
          reporter &&
          canViewTaskForUser(reporter, target, host.projects, host.teams)
        ) {
          host.notify({
            recipientId: reporter.id,
            kind: 'approval',
            actorId: host.actorId,
            target: { type: 'task', id: target.id, parentId: null },
            preview: `${record.code} marked duplicate of ${target.key ?? target.title}`,
          });
        }
      }
      const result: RequestOperationResult = {
        ok: true,
        requestId,
        resultItemId: target.id,
      };
      remember(store, key, result);
      host.showToast(
        `Marked duplicate · ${record.code}`,
        `Linked to ${target.key ?? target.title}. No new work item was created.`,
        'info'
      );
      return result;
    }

    if (action === 'reassign') {
      const team = host.teams.find((t) => t.id === payload.teamId);
      if (!team) return fail('Choose a destination team.');
      if (team.id === record.teamId) return fail('Choose a different team.');
      if (!reason) return fail('Add a reason for moving this request.');
      const newVersion = record.version + 1;
      saveRecord(store, {
        ...record,
        teamId: team.id,
        version: newVersion,
        reviewRequest: null,
        history: [
          ...record.history,
          entry(host.actorId, 'reassigned', `Moved to ${team.name}: ${reason}`, newVersion),
        ],
      });
      const result: RequestOperationResult = { ok: true, requestId };
      remember(store, key, result);
      host.showToast(
        `Moved ${record.code}`,
        `Now in ${team.name} intake.`,
        'info'
      );
      return result;
    }

    if (record.reviewRequest?.kind === 'info') {
      return fail('Revision was already requested for this version.');
    }
    if (!reason) return fail('Explain what the reporter should revise.');
    const newVersion = record.version + 1;
    saveRecord(store, {
      ...record,
      version: newVersion,
      reviewRequest: {
        kind: 'info',
        reason,
        actorId: host.actorId,
        at: nowTimeStr(),
        version: newVersion,
      },
      history: [
        ...record.history,
        entry(host.actorId, 'info_requested', `Revision requested: ${reason}`, newVersion),
      ],
    });
    const result: RequestOperationResult = { ok: true, requestId };
    remember(store, key, result);
    host.showToast('Revision requested', `Waiting for ${reporterName(host, record.reporterId)}.`, 'info');
    return result;
  };
  return triage;
}
