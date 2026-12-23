import React, { useMemo, useState } from 'react';
import { AlertTriangle, Lock, Plus } from 'lucide-react';
import { useAchilles } from '../../../../store/AchillesContext';
import { StatusBadge } from '../../taskVisuals';
import { cn } from '../../../../lib/cn';
import type { TaskItem, TaskStatus } from '../../../../types/achilles';
import { formatDate } from '../dates';
import { applyApprovalAction, approvalStatusText, type ApprovalAction } from '../approvals';
import { computeReadiness } from '../health';
import {
  asWorkItem,
  getApproval,
  isApprovalTask,
  isItemDone,
  publishDateOf,
  teamIdentity,
} from '../items';
import { useDeliveryStore } from '../store';
import {
  Badge,
  ButtonRow,
  EmptyState,
  FormError,
  GhostButton,
  PrimaryButton,
  ProgressBar,
  ReadOnlyNote,
  SecondaryButton,
  SectionHeading,
  SurfaceSection,
  selectClass,
} from './shared';
import type { ProjectTabProps } from './context';
import { displayTeamName, itemLabel } from './context';
import {
  AddWorkDialog,
  ApprovalDialog,
  ItemEditDialog,
  ReopenDialog,
  type AddWorkPayload,
  type ItemEditPatch,
} from './WorkItemDialogs';

type DialogAction = Exclude<ApprovalAction['type'], 'approve'>;

function nextStep(status: TaskStatus): { to: TaskStatus; label: string } | null {
  if (status === 'triage' || status === 'backlog' || status === 'todo') {
    return { to: 'in_progress', label: 'Start' };
  }
  if (status === 'in_progress') return { to: 'in_review', label: 'Submit for review' };
  if (status === 'in_review') return { to: 'done', label: 'Complete' };
  return null;
}

export const ProjectWorkTab: React.FC<ProjectTabProps> = (tab) => {
  const {
    props,
    project,
    scopedItems,
    allItems,
    delivery,
    access,
    current,
    users,
    orgTeams,
    personaKey,
    health,
    commit,
    onClassic,
  } = tab;
  const { addTask, updateTask, showToast } = useAchilles();
  const active = delivery.status === 'active' && project.status !== 'archived';
  const canAddWork = active && current.orgRole !== 'guest';
  const userById = useMemo(() => new Map(users.map((user) => [user.id, user])), [users]);
  const [teamFilter, setTeamFilter] = useState('all');
  const [priorityFilter, setPriorityFilter] = useState('all');
  const [addOpen, setAddOpen] = useState(false);
  const [editItem, setEditItem] = useState<TaskItem | null>(null);
  const [reopenItem, setReopenItem] = useState<TaskItem | null>(null);
  const [approvalState, setApprovalState] = useState<{ item: TaskItem; action: DialogAction } | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [topError, setTopError] = useState('');

  const setRowError = (id: string, message: string) =>
    setRowErrors((currentErrors) => ({ ...currentErrors, [id]: message }));

  const teamOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of scopedItems) {
      const identity = teamIdentity(item, delivery, orgTeams);
      map.set(identity.key, identity.label);
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [scopedItems, delivery, orgTeams]);

  const shownItems = useMemo(() => {
    const sorted = [...scopedItems].sort((a, b) => {
      const aEpic = a.issueType === 'epic' ? 0 : 1;
      const bEpic = b.issueType === 'epic' ? 0 : 1;
      if (aEpic !== bEpic) return aEpic - bEpic;
      const due = (a.dueDate || '9999-99-99').localeCompare(b.dueDate || '9999-99-99');
      if (due !== 0) return due;
      return (a.key ?? a.title).localeCompare(b.key ?? b.title);
    });
    return sorted.filter((item) => {
      if (priorityFilter !== 'all' && item.priority !== priorityFilter) return false;
      if (teamFilter !== 'all' && teamIdentity(item, delivery, orgTeams).key !== teamFilter) return false;
      return true;
    });
  }, [scopedItems, delivery, orgTeams, priorityFilter, teamFilter]);

  const applyApproval = (
    item: TaskItem,
    actionType: ApprovalAction['type'],
    note: string
  ): string | null => {
    const approval = getApproval(item, delivery);
    if (!approval) return 'This work item is not an approval.';
    if (!access.canEditItem(item) || !active) return 'This approval cannot be changed right now.';
    const outcome = applyApprovalAction(
      delivery,
      item,
      {
        type: actionType,
        actorId: current.id,
        version: approval.version,
        note,
      } as ApprovalAction,
      { canReviseScope: access.canManage }
    );
    const nextDelivery = outcome.value?.delivery;
    if (nextDelivery && nextDelivery !== delivery) {
      commit(() => nextDelivery);
    }
    if (!outcome.ok) return outcome.error;
    if (outcome.value.taskStatus) {
      const updated = updateTask(item.id, { status: outcome.value.taskStatus });
      if (!updated) {
        return 'The approval was recorded, but the work item status could not be updated.';
      }
    }
    const updatedDelivery = nextDelivery ?? delivery;
    const newlyReady = scopedItems.filter((candidate) => {
      if (updatedDelivery.readyNotified?.[candidate.id]) return false;
      const deps = updatedDelivery.dependencies[candidate.id] ?? [];
      if (!deps.includes(item.id)) return false;
      return computeReadiness(candidate, allItems, updatedDelivery, project.id).ready;
    });
    if (newlyReady.length > 0) {
      commit((currentDelivery) => ({
        ...currentDelivery,
        readyNotified: {
          ...(currentDelivery.readyNotified ?? {}),
          ...Object.fromEntries(newlyReady.map((candidate) => [candidate.id, true])),
        },
      }));
      showToast(
        newlyReady.length === 1 ? `${itemLabel(newlyReady[0])} ready` : `${newlyReady.length} items ready`,
        'All prerequisites cleared.',
        'success'
      );
    }
    return null;
  };

  const approveDirect = (item: TaskItem) => {
    setTopError('');
    if (!active || !access.canEditItem(item)) {
      setRowError(item.id, 'You cannot update this item right now.');
      return;
    }
    const readiness = computeReadiness(item, allItems, delivery, project.id);
    if (!readiness.ready) {
      setRowError(item.id, readiness.reasons.join('; '));
      return;
    }
    const failure = applyApproval(item, 'approve', '');
    if (failure) setRowError(item.id, failure);
    else setRowError(item.id, '');
  };

  const confirmPublication = (item: TaskItem) => {
    setTopError('');
    if (!active || !access.canEditItem(item)) {
      setRowError(item.id, 'You cannot update this item right now.');
      return;
    }
    const readiness = computeReadiness(item, allItems, delivery, project.id);
    if (!readiness.ready) {
      setRowError(item.id, readiness.reasons.join('; '));
      return;
    }
    const updated = updateTask(item.id, { status: 'done' });
    if (!updated) {
      setRowError(item.id, 'The publication could not be confirmed. Check your access and try again.');
      return;
    }
    setRowError(item.id, '');
  };

  const advance = (item: TaskItem, to: TaskStatus) => {
    setTopError('');
    if (!active || !access.canEditItem(item)) {
      setRowError(item.id, 'You cannot update this item right now.');
      return;
    }
    const updated = updateTask(item.id, { status: to });
    if (!updated) {
      setRowError(item.id, 'This item could not be updated. Check your access and try again.');
      return;
    }
    setRowError(item.id, '');
  };

  const reopenDone = (item: TaskItem, reason: string): string | null => {
    if (!reason.trim()) return 'Enter a reason for reopening this completed item.';
    if (!access.canEditItem(item) || !active) return 'You cannot update this item right now.';
    const updated = updateTask(item.id, { status: 'in_review' });
    return updated ? null : 'This item could not be reopened. Check your access and try again.';
  };

  const saveItem = (item: TaskItem, patch: ItemEditPatch): string | null => {
    if (!access.canEditItem(item) || !active) return 'You cannot update this item right now.';
    const updated = updateTask(item.id, {
      title: patch.title,
      assigneeId: patch.assigneeId,
      startDate: patch.startDate || undefined,
      dueDate: patch.dueDate,
      priority: patch.priority,
    });
    return updated ? null : 'This item could not be updated. Check your access and try again.';
  };

  const createWork = (payload: AddWorkPayload): string | null => {
    if (!canAddWork) return 'You cannot add work to this project right now.';
    const team = orgTeams.find((candidate) => candidate.id === payload.teamId);
    const taskId = addTask({
      title: payload.title,
      issueType: payload.issueType,
      priority: payload.priority,
      status: 'todo',
      dueDate: payload.dueDate || undefined,
      startDate: payload.startDate || undefined,
      projectId: project.id,
      epicId: payload.parentId || undefined,
      assigneeId: payload.assigneeId,
      reporterId: current.id,
      sourceType: 'personal',
      sourceLabel: project.name,
      sourceModule: 'tasks',
    });
    if (!taskId) return 'The work item could not be created. Try again.';
    useDeliveryStore.getState().setItemMeta(
      personaKey,
      project.id,
      taskId,
      {
        teamId: team?.id,
        teamLabel: team?.name ?? 'Unassigned',
        role: 'task',
      },
      delivery
    );
    return null;
  };

  const epics = scopedItems.filter((item) => item.issueType === 'epic');

  return (
    <div className="space-y-2">
      <SurfaceSection>
        <SectionHeading
          aside={
            <ButtonRow>
              {onClassic && (
                <SecondaryButton onClick={onClassic}>Board, sprints &amp; backlog</SecondaryButton>
              )}
              <PrimaryButton
                onClick={() => setAddOpen(true)}
                disabled={!canAddWork}
                title={!active ? 'This project is read-only.' : current.orgRole === 'guest' ? 'External guests cannot add project work.' : undefined}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Add work
              </PrimaryButton>
            </ButtonRow>
          }
        >
          Work
        </SectionHeading>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex items-center gap-2 text-xs text-fg-2">
            Team
            <select
              aria-label="Filter by team"
              className={selectClass}
              value={teamFilter}
              onChange={(event) => setTeamFilter(event.target.value)}
            >
              <option value="all">All teams</option>
              {teamOptions.map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-xs text-fg-2">
            Priority
            <select
              aria-label="Filter by priority"
              className={selectClass}
              value={priorityFilter}
              onChange={(event) => setPriorityFilter(event.target.value)}
            >
              <option value="all">All priorities</option>
              <option value="urgent">Urgent</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </label>
          <span className="ml-auto text-xs tabular-nums text-fg-3">
            {health.progress.done}/{health.progress.total} deliverables
          </span>
        </div>
        <FormError>{topError}</FormError>
        {health.visibleCauses.length > 0 && (
          <div className="rounded-md border border-border px-3 py-2">
            <p className="inline-flex items-center gap-1.5 text-xs font-medium cal-tone-orange text-[var(--ce-text)]">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
              {health.visibleCauses.length} delivery check{health.visibleCauses.length === 1 ? '' : 's'} need attention
            </p>
            <ul className="mt-1 space-y-1">
              {health.visibleCauses.map((cause, index) => (
                <li key={`${cause.kind}-${cause.itemId ?? index}`} className="text-xs text-fg-2">
                  {cause.itemId ? (
                    <button
                      type="button"
                      onClick={() => props.open({ kind: 'item', id: cause.itemId! })}
                      className="text-left underline decoration-border underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      {cause.label}
                    </button>
                  ) : (
                    cause.label
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        {!active && (
          <ReadOnlyNote>
            {delivery.status === 'archived' || project.status === 'archived'
              ? 'Archived projects are read-only.'
              : delivery.status === 'accepted'
                ? 'Accepted projects are read-only. Reopen the project from Controls to change delivery.'
                : 'This project is read-only.'}
          </ReadOnlyNote>
        )}

        {scopedItems.length === 0 ? (
          <EmptyState
            action={
              canAddWork ? <SecondaryButton onClick={() => setAddOpen(true)}>Add work</SecondaryButton> : undefined
            }
          >
            No work yet. Add a task or start with an epic.
          </EmptyState>
        ) : shownItems.length === 0 ? (
          <EmptyState>No work matches these filters.</EmptyState>
        ) : (
          <div className="@container divide-y divide-border border-y border-border" role="list" aria-label="Project work">
            {shownItems.map((item) => {
              const isApproval = isApprovalTask(item, delivery);
              const approval = isApproval ? getApproval(item, delivery) : null;
              const isEpic = item.issueType === 'epic';
              const isPublish =
                delivery.itemMeta[item.id]?.role === 'publish' ||
                Boolean(item.labels?.some((label) => label.toLowerCase() === 'publication'));
              const done = isItemDone(item, delivery);
              const readiness = computeReadiness(item, allItems, delivery, project.id);
              const publish = publishDateOf(item, delivery);
              const canEdit = access.canEditItem(item) && active;
              const assignee = userById.get(item.assigneeId);
              const team = displayTeamName(item, delivery, orgTeams);
              const step = isApproval || isPublish || isEpic ? null : nextStep(item.status);
              const childItems = isEpic
                ? scopedItems.filter((candidate) => candidate.epicId === item.id || asWorkItem(candidate).parentId === item.id)
                : [];
              return (
                <div key={item.id} role="listitem" className="space-y-1.5 py-2.5">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2 @[900px]:grid @[900px]:grid-cols-[minmax(0,1fr)_112px_136px_112px_104px_200px]">
                    <div className="w-full min-w-0">
                      <button
                        type="button"
                        onClick={() => props.open({ kind: 'item', id: item.id })}
                        className="group/title block max-w-full cursor-pointer rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <span className="flex min-w-0 items-baseline gap-2">
                          <span className="shrink-0 text-xs tabular-nums text-fg-3">{item.key ?? '—'}</span>
                          <span className={cn(
                              'min-w-0 text-sm group-hover/title:underline @[900px]:truncate',
                              done ? 'text-fg-3 line-through' : 'font-medium text-foreground'
                            )}
                            title={item.title}>
                            {item.title}
                          </span>
                        </span>
                        {isEpic && childItems.length > 0 && (
                          <span className="mt-1 block max-w-[220px]">
                            <ProgressBar
                              done={childItems.filter((child) => isItemDone(child, delivery)).length}
                              total={childItems.length}
                              label={`${item.title}: ${childItems.filter((child) => isItemDone(child, delivery)).length} of ${childItems.length} items done`}
                            />
                          </span>
                        )}
                      </button>
                    </div>
                    <span className="max-w-40 truncate text-xs text-fg-2" title={team}>
                      {team}
                    </span>
                    <span className="min-w-0">
                      {isApproval && approval ? (
                        <Badge tone={approval.status === 'approved' ? 'green' : approval.status === 'rejected' ? 'red' : 'orange'}>
                          {approvalStatusText(approval.status)}
                        </Badge>
                      ) : isEpic ? (
                        <Badge tone="purple">Epic</Badge>
                      ) : (
                        <StatusBadge status={item.status} />
                      )}
                    </span>
                    <span className="max-w-40 truncate text-xs text-fg-2" title={assignee?.name}>
                      {assignee?.name ?? 'Unassigned'}
                    </span>
                    <span className="whitespace-nowrap text-xs tabular-nums text-fg-2">
                      {publish ? `Publish ${formatDate(publish)}` : formatDate(item.dueDate)}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5 @max-[900px]:w-full @[900px]:justify-end">
                      {canEdit && !isEpic && !isApproval && !isPublish && step && (
                        <PrimaryButton
                          disabled={!readiness.ready}
                          title={!readiness.ready ? readiness.reasons.join('; ') : undefined}
                          onClick={() => advance(item, step.to)}
                        >
                          {step.label}
                        </PrimaryButton>
                      )}
                      {canEdit && !isEpic && !isApproval && !isPublish && done && (
                        <GhostButton onClick={() => setReopenItem(item)}>Reopen</GhostButton>
                      )}
                      {canEdit && isPublish && !done && (
                        <PrimaryButton
                          disabled={!readiness.ready}
                          title={!readiness.ready ? readiness.reasons.join('; ') : undefined}
                          onClick={() => confirmPublication(item)}
                        >
                          Confirm publication
                        </PrimaryButton>
                      )}
                      {isApproval && approval && canEdit && (
                        <>
                          {approval.status === 'pending' && (
                            <>
                              <PrimaryButton
                                disabled={!readiness.ready}
                                title={!readiness.ready ? readiness.reasons.join('; ') : undefined}
                                onClick={() => approveDirect(item)}
                              >
                                Approve
                              </PrimaryButton>
                              <GhostButton onClick={() => setApprovalState({ item, action: 'request_changes' })}>
                                Request changes
                              </GhostButton>
                              <GhostButton onClick={() => setApprovalState({ item, action: 'reject' })}>
                                Reject
                              </GhostButton>
                            </>
                          )}
                          {approval.status === 'changes_requested' && (
                            <PrimaryButton onClick={() => setApprovalState({ item, action: 'resubmit' })}>
                              Resubmit revision
                            </PrimaryButton>
                          )}
                          {approval.status === 'rejected' && access.canManage && (
                            <PrimaryButton onClick={() => setApprovalState({ item, action: 'revise_scope' })}>
                              Revise scope
                            </PrimaryButton>
                          )}
                        </>
                      )}
                      {canEdit && (
                        <GhostButton onClick={() => setEditItem(item)}>Edit</GhostButton>
                      )}
                    </div>
                  </div>
                  {!readiness.ready && !done && (
                    <p className="text-xs cal-tone-orange text-[var(--ce-text)]">
                      <Lock className="mr-1 inline h-3 w-3" aria-hidden="true" />
                      {readiness.reasons.join('; ')}
                    </p>
                  )}
                  {isApproval && approval && (
                    <div className="space-y-1 text-xs text-fg-3">
                      <p>
                        Version {approval.version}
                        {approval.reason ? ` · ${approval.reason}` : ''}
                        {approval.revisionNote ? ` · Revision: ${approval.revisionNote}` : ''}
                      </p>
                      {approval.history.length > 0 && (
                        <details>
                          <summary className="cursor-pointer text-fg-2 hover:text-foreground">
                            Decision history ({approval.history.length})
                          </summary>
                          <ul className="mt-1 space-y-1 pl-2">
                            {approval.history.map((event) => (
                              <li key={event.id} className={event.ignored ? 'text-[var(--ce-text)] cal-tone-orange' : undefined}>
                                v{event.version} · {event.action}
                                {event.note ? ` — ${event.note}` : ''}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </div>
                  )}
                  {rowErrors[item.id] && <FormError>{rowErrors[item.id]}</FormError>}
                </div>
              );
            })}
          </div>
        )}
        <p className="text-xs text-fg-3">
          Work cannot move forward while its prerequisites or subtasks are open.
        </p>
      </SurfaceSection>

      <AddWorkDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        orgTeams={orgTeams}
        users={users}
        epics={epics}
        leadId={project.leadId}
        onCreate={createWork}
      />
      <ItemEditDialog
        open={editItem !== null}
        onOpenChange={(open) => {
          if (!open) setEditItem(null);
        }}
        item={editItem}
        users={users}
        onSave={(patch) => (editItem ? saveItem(editItem, patch) : 'This item is no longer available.')}
      />
      <ReopenDialog
        open={reopenItem !== null}
        onOpenChange={(open) => {
          if (!open) setReopenItem(null);
        }}
        item={reopenItem}
        onConfirm={(reason) =>
          reopenItem ? reopenDone(reopenItem, reason) : 'This item is no longer available.'
        }
      />
      <ApprovalDialog
        open={approvalState !== null}
        onOpenChange={(open) => {
          if (!open) setApprovalState(null);
        }}
        item={approvalState?.item ?? null}
        action={approvalState?.action ?? null}
        onConfirm={(action, note) =>
          approvalState ? applyApproval(approvalState.item, action, note) : 'This approval is no longer available.'
        }
      />
    </div>
  );
};
