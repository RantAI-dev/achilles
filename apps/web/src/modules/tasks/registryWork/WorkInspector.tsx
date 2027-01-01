import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Circle, CircleCheck, CircleDot } from 'lucide-react';
import { cn } from '../../../lib/cn';
import { focusLost } from '../../../lib/focusLost';
import { leaveOverlay, usePhoneBack } from '../../../lib/usePhoneBack';
import { workChangeError, workParent } from '../../../lib/workHierarchy';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskStatus } from '../../../types/achilles';
import {
  AttachmentsShortcutButton,
  scrollAndFocusSection,
} from '../attachments/AttachmentsShortcutButton';
import type { ItemSurfaceProps } from '../workSurface';
import { GrowingText, Section } from '../taskDetailParts';
import { detailGridClass, detailRestClass } from '../workDetail/detailStyles';
import { isEditableElement } from '../workDetail/editableFocus';
import { WorkDrawer } from '../workDetail/WorkDrawer';
import { CreateWorkDialog } from './CreateWorkDialog';
import { useDemoWorkNotifier } from './demoWorkNotify';
import { InspectorActivity } from './InspectorActivity';
import { InspectorFields } from './InspectorFields';
import { WorkStepAction } from './InspectorKeyFields';
import { InspectorStructure } from './InspectorStructure';
import { PhoneKeyFields } from './PhoneKeyFields';
import { WorkStatusBadge, WorkTypeIcon } from './Visuals';
import {
  childTypeName,
  directMoveBlocked,
  flowFor,
  kindOf,
  stageIndex,
  stageLabel,
  statusForStage,
} from './workflow';
import { WorkCommentComposer } from './WorkCommentComposer';
import { canAddChildTo } from '../connectedWork/itemRules';
import { canEditTask, ensureItemIncluded, isTaskArchived, parentCycleError, parentOf } from './workRules';
import { useWorkPrefs } from './useWorkPrefs';

export type WorkInspectorProps = ItemSurfaceProps & {
  /** Shown directly under Description, above Acceptance criteria. */
  attachments?: React.ReactNode;
  attachmentCount?: number;
  onOpenAttachments?: () => void;
  /** Compact phone layout inside PhoneTaskPage: single header, key fields at top, docked composer. */
  phone?: boolean;
  /** Dock element owned by PhoneTaskPage where the phone comment composer is portaled. */
  phoneDock?: HTMLElement | null;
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
    onOpenAttachments,
    phone = false,
    phoneDock = null,
    children,
  } = props;
  const fallbackAttachmentsRef = useRef<HTMLElement>(null);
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
  // Counts refusals, so that the same refusal twice scrolls to its message twice.
  const [failure, setFailure] = useState({ text: '', count: 0 });
  const error = failure.text;
  const setError = (text: string) =>
    setFailure((prev) => (text || prev.text ? { text, count: prev.count + 1 } : prev));
  // The title is checked on every key: its message must not pull the page back while someone types.
  const setTypingError = (text: string) =>
    setFailure((prev) => (prev.text === text ? prev : { text, count: prev.count + 1 }));
  const [promoteError, setPromoteError] = useState('');
  const [liveMessage, setLiveMessage] = useState('');
  const [childOpen, setChildOpen] = useState(false);
  usePhoneBack(childOpen, () => setChildOpen(false));
  const pendingWorkflowFocusRef = useRef(false);
  const workflowButtonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const footerActionRef = useRef<HTMLButtonElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    setTitleDraft(item.title);
    setError('');
    setPromoteError('');
  }, [item.id, item.title]);

  useEffect(() => {
    if (!phone || !failure.text || !errorRef.current) return;
    const el = errorRef.current;
    const panel = el.parentElement;
    if (!panel || typeof panel.scrollTo !== 'function') return;
    const elRect = el.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const topDelta = elRect.top - panelRect.top - 12;
    if (topDelta < 0) {
      panel.scrollTo({ top: Math.max(0, panel.scrollTop + topDelta) });
      return;
    }
    const composerHeight = Number.parseFloat(getComputedStyle(panel).getPropertyValue('--composer-height')) || 0;
    const bottomDelta = elRect.bottom - (panelRect.bottom - composerHeight - 12);
    if (bottomDelta > 0) {
      panel.scrollTo({ top: panel.scrollTop + bottomDelta });
    }
  }, [phone, failure]);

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
      setTypingError('Use a title of 1 to 160 characters.');
      return;
    }
    if (!readOnly) {
      const check = workChangeError(allItems, item, { title: trimmed });
      if (check) setTypingError(check);
      else if (!app.updateTask(item.id, { title: trimmed })) setError('Could not update this work.');
      else setError('');
    }
  };

  const productLinks = workTeams.contexts
    .filter((context) => context.key.startsWith('product:') && inContext(item, context.key))
    .map((context) => ({ key: context.key, name: context.name }));

  const flow = flowFor(item, customTypes);
  const locked = directMoveBlocked(item);
  const currentStage = stageIndex(item.status);

  useEffect(() => {
    if (!pendingWorkflowFocusRef.current) return;
    pendingWorkflowFocusRef.current = false;
    // Becoming the current step disables the clicked workflow button and blurs it to body.
    if (!focusLost()) return;
    const buttons = workflowButtonsRef.current;
    const nextEnabled = buttons.slice(currentStage + 1).find((button) => button && !button.disabled);
    const prevEnabled = [...buttons.slice(0, currentStage)].reverse().find((button) => button && !button.disabled);
    const footerButton = footerActionRef.current && !footerActionRef.current.disabled ? footerActionRef.current : null;
    (nextEnabled ?? prevEnabled ?? footerButton)?.focus({ preventScroll: true });
  }, [currentStage]);
  const nextStatus = item.completed && item.status !== 'done' ? 'todo' : statusForStage(currentStage + 1);
  const nextLabel = item.completed
    ? 'Reopen'
    : currentStage < 3
      ? `Move to ${flow[currentStage + 1]}`
      : '';
  const nextGuard = item.completed || currentStage >= 3 ? null : workChangeError(allItems, item, { status: nextStatus });
  const reporter = item.reporterId ? app.getUserById(item.reporterId) : undefined;
  const isChild = !!workParent(item);
  const parent = parentOf(item, allItems);

  const workflow = (
    <Section title="Workflow">
      {locked && <p className="mb-1.5 text-xs text-fg-3">{locked}</p>}
      <ol className="space-y-0.5">
        {flow.map((label, index) => {
          const current = currentStage === index;
          const past = currentStage > index;
          const Icon = past ? CircleCheck : current ? CircleDot : Circle;
          return (
            <li key={`${label}-${index}`}>
              <button
                ref={(el) => {
                  workflowButtonsRef.current[index] = el;
                }}
                type="button"
                aria-label={`Set status to ${label}`}
                aria-current={current ? 'step' : undefined}
                disabled={readOnly || !!locked || current}
                onClick={() => {
                  pendingWorkflowFocusRef.current = changeStatus(statusForStage(index));
                }}
                className={cn(
                  'inline-flex min-h-8 items-center gap-2 rounded-md px-1 text-[13px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer disabled:cursor-default',
                  current ? 'font-semibold text-foreground' : past ? 'text-fg-2' : 'text-fg-3',
                  !current && !readOnly && !locked && 'hover:bg-hover hover:text-foreground',
                )}
              >
                <Icon className={cn('h-3.5 w-3.5', past ? 'text-ok' : current ? 'text-primary' : 'text-fg-3')} />
                {label}
              </button>
            </li>
          );
        })}
      </ol>
    </Section>
  );

  const footer = (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-background px-4 py-3">
      <WorkStepAction
        locked={locked}
        readOnly={readOnly}
        completed={item.completed}
        nextLabel={nextLabel}
        nextGuard={nextGuard}
        onAdvance={() => changeStatus(nextStatus)}
        actionRef={footerActionRef}
        variant="footer"
      />
    </div>
  );

  return (
    <WorkDrawer
      label={`${item.key ?? 'Work'} details`}
      project={project}
      itemKey={item.key ?? 'Work'}
      onClose={onClose}
      hideHeader={phone}
      footer={phone ? undefined : footer}
    >
      {readOnlyReason && (
        <p className="cal-tone-orange mb-3 mt-3 rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]">
          {readOnlyReason}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <WorkTypeIcon kind={kindOf(item)} className="h-4 w-4" />
        <span className="text-xs font-medium text-fg-2">
          {kindOf(item)}
          {isChild ? ' · Child' : ''}
        </span>
        <WorkStatusBadge item={item} customTypes={customTypes} />
        <AttachmentsShortcutButton
          count={attachmentCount}
          onClick={() => {
            if (onOpenAttachments) onOpenAttachments();
            else scrollAndFocusSection(fallbackAttachmentsRef.current);
          }}
        />
      </div>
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
        <p ref={errorRef} role="alert" className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
          {error}
        </p>
      )}
      <p role="status" aria-live="polite" className="sr-only">
        {liveMessage}
      </p>

      {phone && (
        <PhoneKeyFields
          item={item}
          users={app.users}
          customTypes={customTypes}
          readOnly={readOnly}
          locked={locked}
          nextLabel={nextLabel}
          nextGuard={nextGuard}
          onAdvance={() => changeStatus(nextStatus)}
          actionRef={footerActionRef}
          patch={patch}
          onStatusChange={changeStatus}
          currentUserId={app.currentUser.id}
        />
      )}

      <div className={detailGridClass}>
        <InspectorFields
          item={item}
          projects={projects}
          users={app.users}
          teams={app.teams}
          sprints={app.sprints}
          customTypes={customTypes}
          readOnly={readOnly}
          hideKeyFields={phone}
          patch={patch}
          onTeamChange={changeTeam}
          onStatusChange={changeStatus}
          onOpenProduct={(key) => open({ kind: 'product', id: key.slice('product:'.length) })}
          productLinks={productLinks}
          reporter={reporter}
          currentUserId={app.currentUser.id}
          attachments={
            attachments ?? (
              <section
                ref={fallbackAttachmentsRef}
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
          workflow={workflow}
        >
          {children}
        </InspectorFields>
        <div className={detailRestClass}>
          <InspectorStructure
            item={item}
            allItems={allItems}
            projects={projects}
            users={app.users}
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
          />

          <InspectorActivity
            item={item}
            currentUser={app.currentUser}
            users={app.users}
            projects={app.projects}
            teams={app.teams}
            getUser={app.getUserById}
            readOnly={!canComment}
            hideComposer={phone}
            onComment={postComment}
          />
        </div>
      </div>

      {phone && phoneDock && canComment && createPortal(
        <WorkCommentComposer
          item={item}
          currentUser={app.currentUser}
          users={app.users}
          projects={app.projects}
          teams={app.teams}
          readOnly={!canComment}
          docked
          onComment={postComment}
        />,
        phoneDock,
      )}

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
