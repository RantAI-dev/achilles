import React, { useEffect, useMemo, useState } from 'react';
import { Circle, CircleCheck, CircleDot, X } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { cn } from '../../../lib/cn';
import { workChangeError, workParent } from '../../../lib/workHierarchy';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskStatus } from '../../../types/achilles';
import type { ItemSurfaceProps } from '../workSurface';
import { GrowingText, Section } from '../taskDetailParts';
import { CreateWorkDialog } from './CreateWorkDialog';
import { InspectorActivity } from './InspectorActivity';
import { InspectorFields } from './InspectorFields';
import { InspectorStructure } from './InspectorStructure';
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
import { ensureItemIncluded, isTaskArchived, parentCycleError } from './workRules';
import { useWorkPrefs } from './useWorkPrefs';

export type WorkInspectorProps = ItemSurfaceProps & {
  children?: React.ReactNode;
  onClose: () => void;
};

export const WorkInspector: React.FC<WorkInspectorProps> = (props) => {
  const { item, projects, items, teams: workTeams, inContext, open, onClose, children } = props;
  const app = useAchilles();
  const { state: prefs } = useWorkPrefs();
  const customTypes = prefs.customTypes;
  const allItems = useMemo(() => ensureItemIncluded(item, items), [item, items]);
  const project = item.projectId ? projects.find((row) => row.id === item.projectId) : undefined;
  const archived = isTaskArchived(item, projects);
  const projectMissing = !!item.projectId && !project;
  const focusContext = workTeams.focus ? workTeams.contexts.find((context) => context.key === workTeams.focus) : undefined;
  const focusArchived = !!workTeams.focus && !!focusContext?.archived && inContext(item, workTeams.focus);
  const readOnly = archived || projectMissing || focusArchived;
  const readOnlyReason = archived
    ? 'Read-only · Archived project'
    : focusArchived
      ? 'Read-only · Archived context'
      : projectMissing
        ? 'This item is unavailable or you do not have permission to change it.'
        : null;

  const [titleDraft, setTitleDraft] = useState(item.title);
  const [error, setError] = useState('');
  const [promoteError, setPromoteError] = useState('');
  const [liveMessage, setLiveMessage] = useState('');
  const [childOpen, setChildOpen] = useState(false);

  useEffect(() => {
    setTitleDraft(item.title);
    setError('');
    setPromoteError('');
  }, [item.id, item.title]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement
      ) {
        return;
      }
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
    setError('');
    return true;
  };

  const changeStatus = (status: TaskStatus) => {
    if (readOnly) {
      setError(readOnlyReason ?? 'This work is read-only.');
      return;
    }
    const locked = directMoveBlocked(item);
    if (locked) {
      setError(locked);
      return;
    }
    const guard = workChangeError(allItems, item, { status });
    if (guard) {
      setError(guard);
      return;
    }
    const ok = app.updateTask(item.id, { status });
    if (!ok) {
      setError('Could not change status.');
      return;
    }
    setError('');
    setLiveMessage(`Status changed to ${stageLabel({ ...item, status }, customTypes)}.`);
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

  const flow = flowFor(item, customTypes);
  const locked = directMoveBlocked(item);
  const currentStage = stageIndex(item.status);
  const nextStatus = item.completed && item.status !== 'done' ? 'todo' : statusForStage(currentStage + 1);
  const nextLabel = item.completed
    ? 'Reopen'
    : currentStage < 3
      ? `Move to ${flow[currentStage + 1]}`
      : '';
  const nextGuard = item.completed || currentStage >= 3 ? null : workChangeError(allItems, item, { status: nextStatus });
  const reporter = item.reporterId ? app.getUserById(item.reporterId) : undefined;
  const isChild = !!workParent(item);

  return (
    <aside
      aria-label={`${item.key ?? 'Work'} details`}
      className="flex w-full shrink-0 flex-col border-l border-border bg-background md:w-[460px] xl:w-[540px]"
    >
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-fg-3">
          {project && (
            <>
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color }} />
              <span className="max-w-[140px] truncate">{project.name}</span>
              <span aria-hidden="true">/</span>
            </>
          )}
          <span className="shrink-0 tabular-nums text-fg-2">{item.key ?? 'Work'}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close details"
          className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11 cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-5 pb-6">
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
        </div>
        {isChild && (
          <p className="mt-1.5 text-xs text-fg-3">Show child work in My Work when it is assigned to you.</p>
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
          onStatusChange={changeStatus}
          onOpenProduct={(key) => open({ kind: 'product', id: key.slice('product:'.length) })}
          productLinks={productLinks}
          reporter={reporter}
        >
          {children}
        </InspectorFields>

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
                    type="button"
                    aria-label={`Set status to ${label}`}
                    aria-current={current ? 'step' : undefined}
                    disabled={readOnly || !!locked || current}
                    onClick={() => changeStatus(statusForStage(index))}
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

        <InspectorStructure
          item={item}
          allItems={allItems}
          projects={projects}
          users={app.users}
          readOnly={readOnly}
          patch={patch}
          onOpen={(id) => open({ kind: 'item', id })}
          onAddChild={() => setChildOpen(true)}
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
          getUser={app.getUserById}
          readOnly={readOnly}
          onComment={(content) => app.addTaskComment(item.id, content)}
        />
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-background px-4 py-3">
        {locked ? (
          <span className="text-xs text-fg-3">{locked}</span>
        ) : readOnly ? (
          <span className="text-xs text-fg-3">Read-only</span>
        ) : nextLabel ? (
          <>
            {nextGuard && <span className="mr-auto text-xs text-fg-3">{nextGuard}</span>}
            <Button
              type="button"
              disabled={!item.completed && !!nextGuard}
              onClick={() => (item.completed ? changeStatus(nextStatus) : changeStatus(nextStatus))}
              className="max-md:h-11"
            >
              {nextLabel}
            </Button>
          </>
        ) : null}
      </div>

      <CreateWorkDialog
        open={childOpen}
        onOpenChange={setChildOpen}
        surface={props}
        defaults={{
          parentId: item.id,
          projectId: item.projectId ?? '',
          typeName: childTypeName(item, customTypes),
          assigneeId: item.assigneeId,
          teamId: item.teamId ?? '',
        }}
        onCreated={() => setLiveMessage('Child work created.')}
      />
    </aside>
  );
};
