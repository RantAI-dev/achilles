import React from 'react';
import { CheckCircle2, Clock, Lock, XCircle } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { cn } from '../../lib/cn';
import type { RequestView } from './requestsTypes';

const STEP_LABEL: Record<string, string> = {
  approved: 'Approved',
  rejected: 'Rejected',
  current: 'Pending review',
  waiting: 'Waiting',
};

export const ApprovalChain: React.FC<{ request: RequestView }> = ({ request }) => {
  const { currentUser, getUserById } = useAchilles();
  const approval = request.approval;
  if (!approval) return null;
  return (
    <section aria-label="Approval chain" className="space-y-3">
      <div>
        <h3 className="text-[13px] font-semibold text-foreground">Approval chain</h3>
        <p className="mt-0.5 text-xs text-fg-3">
          Authoritative routing via your team directory. Decisions apply to the current version.
        </p>
      </div>
      <ol className="divide-y divide-border rounded-lg border border-border bg-card">
        {approval.chain.map((step, index) => {
          const approver = getUserById(step.approverId);
          const isMine = step.state === 'current' && step.approverId === currentUser.id;
          const isRequester = step.approverId === approval.requesterId && index === 0;
          return (
            <li
              key={`${step.approverId}-${index}`}
              className={cn(
                'flex items-center justify-between gap-3 px-3.5 py-3',
                step.state === 'current' && 'bg-brand-soft/60'
              )}
            >
              <div className="flex min-w-0 items-center gap-3">
                <span
                  className={cn(
                    'flex h-7 w-7 shrink-0 items-center justify-center rounded-full border',
                    step.state === 'approved'
                      ? 'cal-tone-green border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                      : step.state === 'rejected'
                        ? 'cal-tone-red border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                        : step.state === 'current'
                          ? 'cal-tone-blue border-transparent bg-[var(--ce-bg)] text-[var(--ce-text)]'
                          : 'border-border bg-muted/40 text-fg-3'
                  )}
                  aria-hidden="true"
                >
                  {step.state === 'approved' ? (
                    <CheckCircle2 className="h-4 w-4" />
                  ) : step.state === 'rejected' ? (
                    <XCircle className="h-4 w-4" />
                  ) : step.state === 'current' ? (
                    <Clock className="h-3.5 w-3.5" />
                  ) : (
                    <Lock className="h-3 w-3" />
                  )}
                </span>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {approver.name}
                    {isRequester && <span className="ml-1.5 text-xs font-normal text-fg-3">Requester</span>}
                  </p>
                  <p className="truncate text-xs text-fg-3">{step.roleLabel}</p>
                </div>
              </div>
              <div className="shrink-0 text-right">
                <span
                  className={cn(
                    'text-xs font-medium',
                    step.state === 'approved'
                      ? 'cal-tone-green text-[var(--ce-text)]'
                      : step.state === 'rejected'
                        ? 'cal-tone-red text-[var(--ce-text)]'
                        : step.state === 'current'
                          ? 'cal-tone-blue text-[var(--ce-text)]'
                          : 'text-fg-3'
                  )}
                >
                  {isMine ? 'Your turn' : STEP_LABEL[step.state]}
                </span>
                {step.timestamp && (
                  <p className="mt-0.5 font-mono text-[11px] tabular-nums text-fg-3">
                    {step.timestamp}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
};
