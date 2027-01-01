import React, { useEffect, useState } from 'react';
import { AlertCircle, Plus } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Checkbox } from '../../../components/ui/checkbox';
import { cn } from '../../../lib/cn';
import type { TaskItem, TaskProject, UserProfile } from '../../../types/achilles';
import { Prop, Section } from '../taskDetailParts';
import { propInputClass } from '../workDetail/detailStyles';
import { inputClass } from './formStyles';
import { isTaskArchived } from './workRules';
import {
  blockerCandidates,
  canHaveChildren,
  childrenOf,
  consumersOf,
  depthOf,
  waitingOnDependency,
  parentCandidates,
  parentOf,
  progressOf,
} from './workRules';
import { directMoveBlocked, isEpic, isRepeatEligible } from './workflow';

export interface InspectorStructureProps {
  item: TaskItem;
  allItems: TaskItem[];
  projects: TaskProject[];
  users: UserProfile[];
  readOnly: boolean;
  patch: (patch: Partial<TaskItem>) => boolean;
  onOpen: (id: string) => void;
  /** Left out where the viewer cannot create work. */
  onAddChild?: () => void;
  onToggleStep: (id: string) => void;
  onAddStep: (title: string) => void;
  onPromoteStep: (id: string) => void;
  promoteError: string;
}

export const InspectorStructure: React.FC<InspectorStructureProps> = ({
  item,
  allItems,
  projects,
  users,
  readOnly,
  patch,
  onOpen,
  onAddChild,
  onToggleStep,
  onAddStep,
  onPromoteStep,
  promoteError,
}) => {
  const [stepTitle, setStepTitle] = useState('');
  useEffect(() => setStepTitle(''), [item.id]);
  const parent = parentOf(item, allItems);
  const children = childrenOf(item, allItems);
  const progress = progressOf(item, allItems);
  const parentList = parentCandidates(item, allItems, projects);
  const parentOptions = parent && !parentList.some((row) => row.id === parent.id) ? [parent, ...parentList] : parentList;
  const blocker = item.blockedByKey ? allItems.find((row) => row.key === item.blockedByKey) : undefined;
  const blockerList = blockerCandidates(item, allItems);
  const blockerOptions = blocker && !blockerList.some((row) => row.id === blocker.id) ? [blocker, ...blockerList] : blockerList;
  const consumers = consumersOf(item, allItems);
  const blocked = waitingOnDependency(item, allItems);
  const steps = item.subtasks ?? [];
  const doneSteps = steps.filter((step) => step.done).length;
  const childAllowed = canHaveChildren(item, allItems);
  const repeatEligible = isRepeatEligible(item, allItems);
  const locked = directMoveBlocked(item);
  const archivedParent = parent ? isTaskArchived(parent, projects) : false;
  const depth = depthOf(item, allItems);

  return (
    <>
      <Section title="Parent & children">
        <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-0.5">
          <Prop label="Parent">
            <select
              aria-label="Parent"
              value={parent?.id ?? ''}
              disabled={readOnly || item.issueType === 'epic'}
              onChange={(event) => patch({ parentId: event.target.value || undefined })}
              className={propInputClass}
            >
              <option value="">No parent</option>
              {parentOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.key ? `${option.key} · ` : ''}
                  {option.title}
                  {option.completed && option.issueType !== 'epic' ? ' (done)' : ''}
                </option>
              ))}
            </select>
          </Prop>
        </dl>
        {isEpic(item) && <p className="mt-1 text-xs text-fg-3">An epic stays at the top level. Progress follows child work.</p>}
        {!isEpic(item) && depth >= 2 && <p className="mt-1 text-xs text-fg-3">This item is at the deepest allowed level (three levels).</p>}
        {parent && (
          <p className="mt-1 text-xs text-fg-3">
            Current parent:{' '}
            <button
              type="button"
              onClick={() => onOpen(parent.id)}
              className="font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
            >
              {parent.key ?? parent.title}
            </button>
            {parent.completed && parent.issueType !== 'epic' ? ' · completed' : ''}
            {archivedParent ? ' · archived' : ''}
          </p>
        )}
        <div className="mt-3 flex items-center justify-between gap-2">
          <h4 className="text-xs font-semibold text-fg-2">Child work</h4>
          {onAddChild && <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={readOnly || !childAllowed}
            onClick={onAddChild}
            title={!childAllowed ? (locked ?? 'Reopen the parent or use a shallower item first.') : undefined}
            className="max-md:h-11"
          >
            <Plus className="h-3.5 w-3.5" />
            Add child
          </Button>}
        </div>
        {children.length > 0 ? (
          <>
            <div className="mt-2 flex items-center gap-2 text-xs text-fg-3">
              <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-ok transition-[width] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
                  style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }}
                />
              </div>
              <span className="shrink-0 tabular-nums">
                {progress.done} of {progress.total} done
              </span>
            </div>
            <ul className="mt-1.5 space-y-0.5">
              {children.map((child) => (
                <li key={child.id}>
                  <button
                    type="button"
                    onClick={() => onOpen(child.id)}
                    className="flex min-h-9 w-full items-center gap-2 rounded-md px-1.5 text-left text-[13px] transition-colors duration-150 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer"
                  >
                    <span className="shrink-0 text-xs tabular-nums text-fg-3">{child.key ?? '—'}</span>
                    <span className={cn('min-w-0 flex-1 truncate', child.completed ? 'text-fg-3 line-through decoration-border' : 'text-foreground')}>
                      {child.title}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="mt-2 text-xs text-fg-3">
            {isEpic(item) ? 'No child work yet. An empty epic stays To do.' : 'No child work yet.'}
          </p>
        )}
      </Section>

      <Section title="Dependencies">
        <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-0.5">
          <Prop label="Blocker">
            <select
              aria-label="Blocker"
              value={item.blockedByKey ?? ''}
              disabled={readOnly}
              onChange={(event) => patch({ blockedByKey: event.target.value || undefined })}
              className={propInputClass}
            >
              <option value="">No prerequisite</option>
              {blockerOptions.map((option) => (
                <option key={option.id} value={option.key ?? option.id}>
                  {option.key ? `${option.key} · ` : ''}
                  {option.title}
                </option>
              ))}
            </select>
          </Prop>
        </dl>
        {blocker ? (
          <p className={cn('mt-1.5 flex flex-wrap items-center gap-1.5 text-xs', blocked ? 'cal-tone-red text-[var(--ce-text)]' : 'text-fg-3')}>
            {blocked && <AlertCircle className="h-3.5 w-3.5 shrink-0" />}
            <span>{blocked ? 'Waiting on' : 'Resolved prerequisite'}</span>
            <button
              type="button"
              onClick={() => onOpen(blocker.id)}
              className="font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
            >
              {blocker.key ?? blocker.title}
            </button>
          </p>
        ) : blocked ? (
          <p className="cal-tone-red mt-1.5 text-xs text-[var(--ce-text)]">
            Blocked by unavailable prerequisite {item.blockedByKey}.
          </p>
        ) : (
          <p className="mt-1.5 text-xs text-fg-3">No prerequisites.</p>
        )}
        {consumers.length > 0 && (
          <div className="mt-2">
            <p className="text-xs text-fg-3">Blocking:</p>
            <ul className="mt-1 flex flex-wrap gap-1.5">
              {consumers.map((consumer) => (
                <li key={consumer.id}>
                  <button
                    type="button"
                    onClick={() => onOpen(consumer.id)}
                    className="inline-flex h-7 items-center rounded-md border border-border px-2 text-xs text-fg-2 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
                  >
                    {consumer.key ?? consumer.title}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>

      <Section title="Checklist" aside={steps.length ? `${doneSteps} of ${steps.length}` : undefined}>
        {promoteError && <p role="alert" className="cal-tone-red mb-1.5 text-xs text-[var(--ce-text)]">{promoteError}</p>}
        {steps.map((step) => (
          <div key={step.id} className="flex min-h-9 items-center gap-2 rounded-md px-0.5 max-md:min-h-11 max-md:gap-0">
            <label className="inline-flex shrink-0 items-center justify-center max-md:-ml-2.5 max-md:h-10 max-md:w-10 max-md:cursor-pointer max-md:has-[:disabled]:cursor-default">
              <Checkbox
                checked={step.done}
                disabled={readOnly || !!step.promotedId}
                onCheckedChange={() => onToggleStep(step.id)}
                aria-label={step.title}
              />
            </label>
            <span className={cn('min-w-0 flex-1 truncate text-sm', step.done ? 'text-fg-3 line-through decoration-border' : 'text-foreground')}>
              {step.title}
            </span>
            {step.promotedId ? (
              <button
                type="button"
                onClick={() => onOpen(step.promotedId!)}
                className="shrink-0 text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
              >
                Promoted
              </button>
            ) : (
              !step.done && (
                <button
                  type="button"
                  disabled={readOnly}
                  onClick={() => onPromoteStep(step.id)}
                  className="shrink-0 text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 disabled:no-underline cursor-pointer"
                >
                  Promote
                </button>
              )
            )}
          </div>
        ))}
        {steps.length === 0 && <p className="mb-1 text-xs text-fg-3">No checklist steps yet.</p>}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const title = stepTitle.trim();
            if (!title) return;
            onAddStep(title);
            setStepTitle('');
          }}
          className="mt-1 flex min-h-9 items-center gap-2 rounded-md px-0.5 max-md:min-h-11"
        >
          <Plus className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
          <input
            value={stepTitle}
            onChange={(event) => setStepTitle(event.target.value)}
            disabled={readOnly}
            placeholder="Add step"
            aria-label="Add step"
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-fg-3 focus:outline-none disabled:opacity-50"
          />
        </form>
      </Section>

      <Section title="Watchers & recurrence">
        <fieldset>
          <legend className="text-xs font-medium text-muted-foreground">Watchers</legend>
          <div className="mt-1.5 grid grid-cols-1 gap-0.5 sm:grid-cols-2">
            {users.map((user) => {
              const watching = (item.watcherIds ?? []).includes(user.id);
              const toggle = () => {
                const current = item.watcherIds ?? [];
                const next = watching
                  ? current.filter((id) => id !== user.id)
                  : [...new Set([...current, user.id])];
                patch({ watcherIds: next.length ? next : undefined });
              };
              return (
                <div key={user.id} className="flex min-h-9 items-center gap-1 rounded-md px-1 text-sm text-foreground max-md:min-h-11">
                  <Checkbox
                    checked={watching}
                    disabled={readOnly}
                    onCheckedChange={toggle}
                    aria-label={user.name}
                  />
                  <button
                    type="button"
                    onClick={toggle}
                    disabled={readOnly}
                    className="min-w-0 flex-1 truncate py-1 text-left text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 cursor-pointer"
                  >
                    {user.name}
                  </button>
                </div>
              );
            })}
          </div>
        </fieldset>
        <label className="mt-3 flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          <span>Repeat after completion</span>
          <select
            aria-label="Repeat after completion"
            value={item.repeat ?? ''}
            disabled={readOnly || (!repeatEligible && !item.repeat)}
            onChange={(event) => patch({ repeat: (event.target.value || undefined) as TaskItem['repeat'] })}
            className={cn(inputClass, 'h-9')}
          >
            <option value="">Never</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
          </select>
        </label>
        {!repeatEligible && (
          <p className="mt-1 text-xs text-fg-3">Weekly or monthly repeat applies to standalone tasks with a due date.</p>
        )}
      </Section>
    </>
  );
};
