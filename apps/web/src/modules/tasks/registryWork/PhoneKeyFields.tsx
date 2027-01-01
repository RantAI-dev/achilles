import React from 'react';
import { Button } from '../../../components/ui/button';
import type { TaskItem, TaskStatus, UserProfile } from '../../../types/achilles';
import { AssigneeControl, DueDateControl, PriorityControl, StatusControl } from './InspectorKeyFields';
import type { CustomWorkType } from './types';

export interface PhoneKeyFieldsProps {
  item: TaskItem;
  users: UserProfile[];
  customTypes: CustomWorkType[];
  readOnly: boolean;
  locked: string | null;
  nextLabel: string;
  nextGuard: string | null;
  onAdvance: () => void;
  actionRef?: React.RefObject<HTMLButtonElement | null>;
  patch: (patch: Partial<TaskItem>) => boolean;
  onStatusChange: (status: TaskStatus) => void;
  currentUserId?: string;
}

const phoneInputClass =
  'h-11 w-full min-w-0 text-ellipsis rounded-md border border-transparent bg-transparent px-1.5 text-base text-foreground placeholder:text-fg-3 transition-colors duration-150 focus-visible:border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60';

const rowClass = 'grid min-h-11 grid-cols-[88px_minmax(0,1fr)] items-center gap-x-2 py-0.5';
const labelClass = 'text-[13px] text-fg-3';

/** Compact top block on phones: Status (+ step action), Assignee, Priority, and Due date before Description. */
export const PhoneKeyFields: React.FC<PhoneKeyFieldsProps> = ({
  item,
  users,
  customTypes,
  readOnly,
  locked,
  nextLabel,
  nextGuard,
  onAdvance,
  actionRef,
  patch,
  onStatusChange,
  currentUserId,
}) => {
  const showStepAction = Boolean(locked || readOnly || nextLabel);

  return (
    <div className="mt-3 rounded-xl border border-border bg-muted/30 px-3 py-0.5">
      <dl className="divide-y divide-border/60">
        <div className={rowClass}>
          <dt className={labelClass}>Status</dt>
          <dd className="min-w-0">
            <StatusControl
              item={item}
              customTypes={customTypes}
              readOnly={readOnly}
              onStatusChange={onStatusChange}
              className={phoneInputClass}
            />
          </dd>
        </div>
      </dl>

      {showStepAction && (
        <div className="border-b border-border/60 pb-2.5 pt-1">
          {locked ? (
            <p className="text-xs text-fg-3">{locked}</p>
          ) : readOnly ? (
            <p className="text-xs text-fg-3">Read-only</p>
          ) : nextLabel ? (
            <div className="flex flex-col gap-1.5">
              {nextGuard && <p className="text-xs text-fg-3">{nextGuard}</p>}
              <Button
                ref={actionRef}
                type="button"
                disabled={!item.completed && !!nextGuard}
                onClick={onAdvance}
                className="h-11 w-full justify-center"
              >
                {nextLabel}
              </Button>
            </div>
          ) : null}
        </div>
      )}

      <dl className="divide-y divide-border/60">
        <div className={rowClass}>
          <dt className={labelClass}>Assignee</dt>
          <dd className="min-w-0 py-0.5">
            <AssigneeControl
              item={item}
              users={users}
              readOnly={readOnly}
              currentUserId={currentUserId}
              patch={patch}
              className={phoneInputClass}
            />
          </dd>
        </div>
        <div className={rowClass}>
          <dt className={labelClass}>Priority</dt>
          <dd className="min-w-0">
            <PriorityControl
              item={item}
              readOnly={readOnly}
              patch={patch}
              className={phoneInputClass}
            />
          </dd>
        </div>
        <div className={rowClass}>
          <dt className={labelClass}>Due date</dt>
          <dd className="min-w-0">
            <DueDateControl
              item={item}
              readOnly={readOnly}
              patch={patch}
              className={phoneInputClass}
            />
          </dd>
        </div>
      </dl>
    </div>
  );
};
