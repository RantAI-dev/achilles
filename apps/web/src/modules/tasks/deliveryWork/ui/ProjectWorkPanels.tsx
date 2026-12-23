import React from 'react';
import { ChevronRight, TriangleAlert } from 'lucide-react';
import type { TaskItem } from '../../../../types/achilles';
import type { DeliveryRisk } from '../health';
import { approvalStatusText } from '../approvals';
import type { ApprovalState } from '../types';
import { DialogShell } from './shared';

export const RiskBanner: React.FC<{ headline: string; onReview: () => void }> = ({ headline, onReview }) => (
  <button
    type="button"
    onClick={onReview}
    className="cal-tone-orange flex min-h-10 w-full items-center gap-2.5 rounded-lg border border-[color-mix(in_oklab,var(--ce-bar)_35%,var(--background))] bg-[color-mix(in_oklab,var(--ce-bar)_9%,var(--background))] px-3.5 py-2 text-left text-[13px] text-[var(--ce-text)] transition-colors duration-150 hover:bg-[color-mix(in_oklab,var(--ce-bar)_15%,var(--background))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
  >
    <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
    <span className="min-w-0 flex-1 text-foreground">{headline}</span>
    <span className="shrink-0 font-medium">Review</span>
    <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
  </button>
);

/** Each delivery risk under the item it belongs to; project-wide ones come last. */
export const DeliveryRisksDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectName: string;
  causes: readonly DeliveryRisk[];
  items: readonly TaskItem[];
  onOpenItem: (id: string) => void;
}> = ({ open, onOpenChange, projectName, causes, items, onOpenItem }) => {
  const groups = new Map<string, string[]>();
  for (const cause of causes) groups.set(cause.itemId ?? '', [...(groups.get(cause.itemId ?? '') ?? []), cause.label]);
  const rows = [...groups].sort(([a], [b]) => Number(!a) - Number(!b));
  return (
    <DialogShell open={open} onOpenChange={onOpenChange} title="Delivery risks" description={projectName}>
      <ul className="divide-y divide-border">
        {rows.map(([id, labels]) => {
          const item = items.find((row) => row.id === id);
          return (
            <li key={id || 'project'} className="py-3 first:pt-0 last:pb-0">
              {item ? (
                <button
                  type="button"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenItem(item.id);
                  }}
                  className="flex max-w-full items-baseline gap-2 rounded-sm text-left text-sm font-medium text-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
                >
                  <span className="shrink-0 text-xs font-normal tabular-nums text-fg-3">{item.key}</span>
                  {item.title}
                </button>
              ) : (
                <p className="text-sm font-medium text-foreground">Project</p>
              )}
              <ul className="mt-1 space-y-1 text-[13px] text-fg-2">
                {labels.map((label) => <li key={label}>{label}</li>)}
              </ul>
            </li>
          );
        })}
      </ul>
    </DialogShell>
  );
};

export const ApprovalHistoryDialog: React.FC<{
  item: TaskItem | null;
  approval: ApprovalState | null;
  onOpenChange: (open: boolean) => void;
}> = ({ item, approval, onOpenChange }) => {
  if (!item || !approval) return null;
  return (
    <DialogShell open onOpenChange={onOpenChange} title="Decision history" description={item.title}>
      <p className="text-sm text-foreground">
        {`Version ${approval.version} · ${approvalStatusText(approval.status)}`}
      </p>
      {approval.reason && <p className="mt-1 text-[13px] text-fg-2">{approval.reason}</p>}
      {approval.revisionNote && <p className="mt-1 text-[13px] text-fg-2">{`Revision: ${approval.revisionNote}`}</p>}
      {approval.history.length === 0 ? (
        <p className="mt-3 text-[13px] text-fg-3">No decisions yet.</p>
      ) : (
        <ul className="mt-3 divide-y divide-border border-t border-border text-[13px] text-fg-2">
          {approval.history.map((event) => (
            <li key={event.id} className="py-2">
              {`Version ${event.version} · ${event.action.replace(/_/g, ' ')}`}
              {event.note ? `: ${event.note}` : ''}
              {event.ignored && <span className="text-fg-3"> (not applied)</span>}
            </li>
          ))}
        </ul>
      )}
    </DialogShell>
  );
};
