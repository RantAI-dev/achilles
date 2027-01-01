import React, { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../../../lib/cn';
import { leaveOverlay, usePhoneBack } from '../../../lib/usePhoneBack';
import { workChangeError } from '../../../lib/workHierarchy';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskStatus } from '../../../types/achilles';
import type { ItemSurfaceProps } from '../workSurface';
import { GrowingText } from '../taskDetailParts';
import { detailGridClass, detailRestClass } from '../workDetail/detailStyles';
import { useNarrowPanel } from '../workDetail/useNarrowPanel';
import { isEditableElement } from '../workDetail/editableFocus';
import { WorkDrawer } from '../workDetail/WorkDrawer';
import { CreateWorkDialog } from './CreateWorkDialog';
import { useDemoWorkNotifier } from './demoWorkNotify';
import { InspectorActivity } from './InspectorActivity';
import { InspectorAddRow, useAddRow } from './InspectorAddRow';
import { InspectorFields } from './InspectorFields';
import { InspectorStatus } from './InspectorStatus';
import { InspectorWatchers, WatchButton } from './InspectorWatchers';
import { PropertyPicker } from '../workDetail/PropertyPicker';
import { InspectorStructure } from './InspectorStructure';
import { WorkTypeIcon } from './Visuals';
import {
  childTypeName,
  directMoveBlocked,
  repeatBlockReason,
  kindOf,
  stageIndex,
  stageLabel,
  statusForStage,
} from './workflow';
import { canAddChildTo } from '../connectedWork/itemRules';
import {
  canEditTask,
  childrenOf,
  consumersOf,
  ensureItemIncluded,
  isTaskArchived,
  parentCycleError,
  parentOf,
} from './workRules';
import { useWorkPrefs } from './useWorkPrefs';

const REPEAT_OPTIONS = [
  { value: '__none__', label: 'Never' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
];

export type WorkInspectorProps = ItemSurfaceProps & {
  /** Shown directly under Description, above Acceptance criteria. */
  attachments?: React.ReactNode;
  /** Shown inside the phone's full-screen page, which brings its own Back. */
  inPhonePage?: boolean;
  /** The product links block; the inspector's own list when left out. */
  product?: React.ReactNode;
  attachmentCount?: number;
  children?: React.ReactNode;
  onClose: () => void;
};

export const WorkInspector: React.FC<WorkInspectorProps> = (props) => {
  const {
    item,
    projects,
    items,
    teams: workTeams,
    inContext,
    open,
    onClose,
    attachments,
    attachmentCount = 0,
    product,
    inPhonePage = false,
    children,
  } = props;
  const app = useAchilles();
  const notifier = useDemoWorkNotifier();
  const { state: prefs } = useWorkPrefs();
  const customTypes = prefs.customTypes;
  const allItems = useMemo(() => ensureItemIncluded(item, items), [item, items]);
  const project = item.projectId ? projects.find((row) => row.id === item.projectId) : undefined;
  const archived = isTaskArchived(item, projects);
  const projectMissing = !!item.projectId && !project;
  const focusContext = workTeams.focus ? workTeams.contexts.find((context) => context.key === workTeams.focus) : undefined;
  const focusArchived = !!workTeams.focus && !!focusContext?.archived && inContext(item, workTeams.focus);
  const canEditByRole = canEditTask(item, projects, app.currentUser, app.teams);
  const canEdit = !archived && !projectMissing && !focusArchived && canEditByRole;
  // Separate capability matching server detail.rs (`can_edit` and `can_comment`).
  const canComment = !archived && !projectMissing && !focusArchived && canEditByRole;
  const readOnly = !canEdit;
  const readOnlyReason = archived
    ? 'Read-only · Archived project'
    : focusArchived
      ? 'Read-only · Archived context'
      : projectMissing
        ? 'This item is unavailable or you do not have permission to change it.'
        : !canEditByRole
          ? 'Read-only · You can view this work but cannot change it.'
          : null;

  const [titleDraft, setTitleDraft] = useState(item.title);
  const [error, setError] = useState('');
  const [promoteError, setPromoteError] = useState('');
  const [liveMessage, setLiveMessage] = useState('');
  const [childOpen, setChildOpen] = useState(false);
  usePhoneBack(childOpen, () => setChildOpen(false));

  useEffect(() => {
    setTitleDraft(item.title);
    setError('');
    setPromoteError('');
  }, [item.id, item.title]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (isEditableElement(document.activeElement)) return;
      if (document.querySelector('[aria-haspopup][aria-expanded="true"], [role="dialog"]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const patch = (change: Partial<TaskItem>): boolean => {
    if (readOnly) {
      setError(readOnlyReason ?? 'This work is read-only.');
      return false;
    }
    if ('parentId' in change && change.parentId) {
      const cycle = parentCycleError(item, change.parentId, allItems);
      if (cycle) {
        setError(cycle);
        return false;
      }
    }
    const guard = workChangeError(allItems, item, change);
    if (guard) {
      setError(guard);
      return false;
    }
    const ok = app.updateTask(item.id, change);
    if (!ok) {
      setError('Could not update this work.');
      return false;
    }
    if ('assigneeId' in change && change.assigneeId && change.assigneeId !== item.assigneeId) {
      notifier.notifyAssigned(item, change.assigneeId);
    }
    setError('');
    return true;
  };

  const changeStatus = (status: TaskStatus): boolean => {
    const refusal = readOnly
      ? readOnlyReason ?? 'This work is read-only.'
      : directMoveBlocked(item) ?? workChangeError(allItems, item, { status });
    if (refusal) {
      setError(refusal);
      return false;
    }
    if (!app.updateTask(item.id, { status })) {
      setError('Could not change status.');
      return false;
    }
    if (status !== item.status) {
      notifier.notifyStatusChanged(item, status);
    }
    setError('');
    setLiveMessage(`Status changed to ${stageLabel({ ...item, status }, customTypes)}.`);
    return true;
  };

  const postComment = (content: string, mentionIds: string[]): boolean => {
    if (!canComment) {
      setError(readOnlyReason ?? 'Comments are read-only for this work.');
      return false;
    }
    const commentId = `cmt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const now = new Date();
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const nextComments = [
      ...(item.comments ?? []),
      {
        id: commentId,
        authorId: app.currentUser.id,
        content,
        timestamp: `Today ${time}`,
        ...(mentionIds.length > 0 ? { mentionIds: [...mentionIds] } : {}),
      },
    ];
    const ok = app.updateTask(item.id, { comments: nextComments });
    if (!ok) return false;
    notifier.notifyCommented({ ...item, comments: nextComments }, content, mentionIds, commentId);
    return true;
  };

  const changeTeam = (teamId: string | null) => {
    if (readOnly) {
      setError(readOnlyReason ?? 'This work is read-only.');
      return;
    }
    const problem = workTeams.assign(item.id, teamId);
    if (problem) {
      setError(problem);
      return;
    }
    setError('');
    setLiveMessage(teamId ? 'Owning team updated.' : 'Owning team cleared.');
  };

  const updateTitle = (value: string) => {
    const next = value.replace(/\n/g, ' ');
    setTitleDraft(next);
    const trimmed = next.trim();
    if (trimmed.length < 1 || trimmed.length > 160) {
      setError('Use a title of 1 to 160 characters.');
      return;
    }
    if (!readOnly) {
      const check = workChangeError(allItems, item, { title: trimmed });
      if (check) setError(check);
      else if (!app.updateTask(item.id, { title: trimmed })) setError('Could not update this work.');
      else setError('');
    }
  };

  const productLinks = workTeams.contexts
    .filter((context) => context.key.startsWith('product:') && inContext(item, context.key))
    .map((context) => ({ key: context.key, name: context.name }));

  const currentStage = stageIndex(item.status);

  const nextGuard =
    item.completed || currentStage >= 3 ? null : workChangeError(allItems, item, { status: statusForStage(currentStage + 1) });
  const reporter = item.reporterId ? app.getUserById(item.reporterId) : undefined;
  const repeatBlocked = repeatBlockReason(item, allItems);
  const repeatEligible = repeatBlocked === null;
  const widthRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrowPanel(widthRef);
  const [tab, setTab] = useState<'details' | 'activity'>('details');
  const activityCount = (item.comments?.length ?? 0) + (item.activityLog?.length ?? 0);
  const activityFeed = (
    <InspectorActivity
      item={item}
      currentUser={app.currentUser}
      users={app.users}
      projects={app.projects}
      teams={app.teams}
      getUser={app.getUserById}
      readOnly={!canComment}
      heading={!narrow}
      onComment={postComment}
    />
  );

  const parent = parentOf(item, allItems);
  const add = useAddRow(item.id, {
    criteria: !!item.acceptance,
    attachment: attachmentCount > 0,
    // A parent is changed or removed in this section, so a parent keeps it open as child work does.
    child: !!parent || childrenOf(item, allItems).length > 0,
    blocker: !!item.blockedByKey || consumersOf(item, allItems).length > 0,
    product: productLinks.length > 0,
  });
  return (
    <WorkDrawer
      label={`${item.key ?? 'Work'} details`}
      project={project}
      itemKey={item.key ?? 'Work'}
      onClose={onClose}
      hideClose={inPhonePage}
      actions={
        <WatchButton
          watching={(item.watcherIds ?? []).includes(app.currentUser.id)}
          disabled={readOnly}
          onToggle={(on) => {
            const current = item.watcherIds ?? [];
            const next = on ? [...new Set([...current, app.currentUser.id])] : current.filter((id) => id !== app.currentUser.id);
            if (patch({ watcherIds: next.length ? next : undefined })) setLiveMessage(on ? 'Watching this work.' : 'Stopped watching.');
          }}
        />
      }
    >
      <div ref={widthRef} aria-hidden="true" className="h-0" />
      {readOnlyReason && (
        <p className="cal-tone-orange mb-3 mt-3 rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]">
          {readOnlyReason}
        </p>
      )}
      {parent && (
        <button
          type="button"
          onClick={() => open({ kind: 'item', id: parent.id })}
          className="-mx-1 mt-1.5 inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1 text-xs text-fg-2 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
        >
          <WorkTypeIcon kind={kindOf(parent)} className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">
            {parent.key ? `${parent.key} · ` : ''}
            {parent.title}
          </span>
        </button>
      )}
      <GrowingText
        aria-label="Title"
        value={titleDraft}
        disabled={readOnly}
        onChange={(event) => updateTitle(event.target.value)}
        onBlur={() => {
          if (!titleDraft.trim() || titleDraft.trim().length > 160) setTitleDraft(item.title);
        }}
        className="mt-2 text-[20px] font-semibold leading-snug tracking-[-0.01em] text-foreground disabled:opacity-70"
      />
      {error && (
        <p role="alert" className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
          {error}
        </p>
      )}
      <p role="status" aria-live="polite" className="sr-only">
        {liveMessage}
      </p>

      {narrow && (
        <div role="tablist" aria-label="Work details" className="mt-4 flex gap-5 border-b border-border">
          {(['details', 'activity'] as const).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              id={`work-tab-${key}`}
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              className={cn(
                '-mb-px inline-flex h-9 cursor-pointer items-center gap-1.5 border-b-2 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11',
                tab === key ? 'border-foreground text-foreground' : 'border-transparent text-fg-3 hover:text-foreground',
              )}
            >
              {key === 'details' ? 'Details' : 'Activity'}
              {key === 'activity' && activityCount > 0 && <span className="text-xs tabular-nums text-fg-3">{activityCount}</span>}
            </button>
          ))}
        </div>
      )}
      {narrow && tab === 'activity' && (
        <div role="tabpanel" aria-labelledby="work-tab-activity">
          {activityFeed}
        </div>
      )}
      <div
        className={cn(detailGridClass, narrow && tab === 'activity' && 'hidden')}
        hidden={narrow && tab === 'activity'}
        role={narrow ? 'tabpanel' : undefined}
        aria-labelledby={narrow ? 'work-tab-details' : undefined}
      >
        <InspectorFields
          item={item}
          projects={projects}
          users={app.users}
          teams={app.teams}
          sprints={app.sprints}
          customTypes={customTypes}
          readOnly={readOnly}
          patch={patch}
          onTeamChange={changeTeam}
          status={
            <InspectorStatus
              item={item}
              customTypes={customTypes}
              readOnly={readOnly}
              onStatusChange={changeStatus}
              nextGuard={nextGuard}
            />
          }
          onOpenProduct={(key) => open({ kind: 'product', id: key.slice('product:'.length) })}
          productLinks={productLinks}
          watchers={
            <InspectorWatchers
              watcherIds={item.watcherIds ?? []}
              users={app.users}
              readOnly={readOnly}
              onChange={(ids) => patch({ watcherIds: ids.length ? ids : undefined })}
            />
          }
          repeat={
            <span className="flex min-w-0 flex-col">
              <PropertyPicker
                label="Repeat after completion"
                value={item.repeat ?? '__none__'}
                disabled={readOnly || (!repeatEligible && !item.repeat)}
                onChange={(next) => patch({ repeat: (next === '__none__' ? undefined : next) as TaskItem['repeat'] })}
                options={REPEAT_OPTIONS}
              />
              {repeatBlocked && <span className="truncate px-1.5 pt-0.5 text-xs text-fg-3">{repeatBlocked}</span>}
            </span>
          }
          reporter={reporter}
          currentUserId={app.currentUser.id}
          shown={add.shown}
          compact={narrow}
          product={product}
          attachments={
            attachments ?? (
              <section
                tabIndex={-1}
                aria-label="Attachments"
                className="mt-7 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <div className="mb-2 flex h-6 items-center justify-between">
                  <h3 className="text-[13px] font-semibold text-foreground">Attachments</h3>
                </div>
                <p className="text-[13px] text-fg-3">No attachments.</p>
              </section>
            )
          }
        >
          {children}
        </InspectorFields>
        <div className={detailRestClass}>
          <InspectorStructure
            item={item}
            allItems={allItems}
            projects={projects}
            readOnly={readOnly}
            patch={patch}
            onOpen={(id) => open({ kind: 'item', id })}
            onAddChild={canAddChildTo(item, app.currentUser) ? () => setChildOpen(true) : undefined}
            onToggleStep={(id) => {
              if (readOnly) return setError(readOnlyReason ?? 'This work is read-only.');
              app.toggleTaskSubtask(item.id, id);
            }}
            onAddStep={(title) => {
              if (readOnly) return setError(readOnlyReason ?? 'This work is read-only.');
              app.addTaskSubtask(item.id, title);
            }}
            onPromoteStep={(id) => {
              if (readOnly) return setError(readOnlyReason ?? 'This work is read-only.');
              const promoted = app.promoteChecklist(item.id, id);
              if (!promoted) setPromoteError('Could not promote this step at this hierarchy level.');
              else {
                setPromoteError('');
                setLiveMessage('Checklist step promoted to child work.');
              }
            }}
            promoteError={promoteError}
            showFamily={add.shown('child')}
            showDependencies={add.shown('blocker')}
          />
          {!readOnly && <InspectorAddRow keys={add.hidden} onAdd={add.reveal} />}

          {!narrow && activityFeed}
        </div>
      </div>

      <CreateWorkDialog
        open={childOpen}
        onOpenChange={setChildOpen}
        surface={{ ...props, open: (destination) => leaveOverlay(() => open(destination)) }}
        defaults={{
          parentId: item.id,
          projectId: item.projectId ?? '',
          typeName: childTypeName(item, customTypes),
          assigneeId: item.assigneeId,
          teamId: item.teamId ?? '',
        }}
        onCreated={() => setLiveMessage('Child work created.')}
      />
    </WorkDrawer>
  );
};
