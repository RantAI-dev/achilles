import React, { useEffect, useRef } from 'react';
import { ArrowRight, RotateCcw } from 'lucide-react';
import { cn } from '../../../lib/cn';
import { focusLost } from '../../../lib/focusLost';
import type { TaskItem, TaskStatus } from '../../../types/achilles';
import { StatusIcon, STATUS_TONE_CLASS } from '../taskVisuals';
import { PropertyPicker, type PickOption } from '../workDetail/PropertyPicker';
import type { CustomWorkType } from './types';
import { directMoveBlocked, flowFor, stageIndex, statusForStage } from './workflow';

export interface InspectorStatusProps {
  item: TaskItem;
  customTypes: CustomWorkType[];
  readOnly: boolean;
  onStatusChange: (status: TaskStatus) => boolean;
  /** Why the next step is refused right now, such as an open prerequisite. */
  nextGuard: string | null;
}

/** The statuses this item can take: its type's four stages, plus where it is when that is outside them. */
export function statusOptions(item: TaskItem, customTypes: CustomWorkType[]): PickOption[] {
  const options: PickOption[] = flowFor(item, customTypes).map((label, index) => {
    const status = statusForStage(index);
    return { value: status, label, icon: <StatusIcon status={status} className={cn('h-3.5 w-3.5', toneText(status))} /> };
  });
  if (item.status === 'backlog' || item.status === 'triage' || item.status === 'declined') {
    const label = item.status === 'declined' ? 'Declined' : item.status === 'triage' ? 'Triage' : 'Backlog';
    options.unshift({ value: item.status, label, icon: <StatusIcon status={item.status} className="h-3.5 w-3.5 text-fg-3" /> });
  }
  return options;
}

const toneText = (status: TaskStatus) => cn(STATUS_TONE_CLASS[status], 'text-[var(--ce-text)]');

/**
 * Status shown once, with the step after it one click away; it replaces the workflow list and the
 * footer's "Move to" button that said the same thing twice.
 */
export const InspectorStatus: React.FC<InspectorStatusProps> = ({ item, customTypes, readOnly, onStatusChange, nextGuard }) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const movedRef = useRef(false);
  const flow = flowFor(item, customTypes);
  const stage = stageIndex(item.status);
  const locked = directMoveBlocked(item);
  const reopen = item.completed;
  const nextStatus: TaskStatus = reopen ? 'todo' : statusForStage(stage + 1);
  const nextLabel = reopen ? 'Reopen' : stage < 3 ? flow[stage + 1] : '';
  const canMove = !readOnly && !locked && !!nextLabel;

  useEffect(() => {
    if (!movedRef.current) return;
    movedRef.current = false;
    // The last step takes its own button away; keep the focus on the status instead of the page.
    if (focusLost()) rootRef.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [item.status]);

  return (
    <div ref={rootRef}>
      {/* When both do not fit, the next step takes its own line rather than cutting either name. */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <PropertyPicker
          label="Status"
          value={item.status}
          disabled={readOnly || !!locked}
          onChange={(next) => onStatusChange(next as TaskStatus)}
          options={statusOptions(item, customTypes)}
          className={cn(
            STATUS_TONE_CLASS[item.status],
            'h-8 max-w-full shrink-0 rounded-md bg-[var(--ce-bg)] px-2.5 max-md:h-11 font-medium text-[var(--ce-text)] hover:bg-[var(--ce-bg)] hover:brightness-[0.97] data-[popup-open]:bg-[var(--ce-bg)] disabled:opacity-100 [&_svg]:text-[var(--ce-text)]',
          )}
        />
        {canMove && (
          <button
            type="button"
            disabled={!reopen && !!nextGuard}
            title={!reopen && nextGuard ? nextGuard : undefined}
            onClick={() => {
              movedRef.current = onStatusChange(nextStatus);
            }}
            aria-label={reopen ? 'Reopen' : `Move to ${nextLabel}`}
            className="ml-auto inline-flex h-8 max-w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border px-2.5 text-[13px] text-fg-2 transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.98] disabled:cursor-default disabled:opacity-50 max-md:h-11"
          >
            {reopen ? <RotateCcw className="h-3.5 w-3.5 shrink-0" /> : <ArrowRight className="h-3.5 w-3.5 shrink-0" />}
            <span className="truncate">{nextLabel}</span>
          </button>
        )}
      </div>
      {(locked || (nextGuard && canMove && !reopen)) && (
        <p className="mt-1.5 text-xs text-fg-3">{locked ?? nextGuard}</p>
      )}
    </div>
  );
};
