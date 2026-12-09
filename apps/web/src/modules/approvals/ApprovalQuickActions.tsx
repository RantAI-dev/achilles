import React from 'react';
import { Check, X } from 'lucide-react';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';

interface ApprovalQuickActionsProps {
  title: string;
  onApprove: () => void;
  onReject: () => void;
  className?: string;
}

const ROUND =
  'grid size-7 place-items-center rounded-full outline-none cursor-pointer transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.94] focus-visible:ring-2 focus-visible:ring-ring';

/**
 * Approve / reject as two round icon buttons for list rows: soft green check, grey cross that
 * turns soft red on hover. Colours come from the calendar palette so every accent in the app is
 * one family. The action names live in the tooltips and aria-labels.
 */
export const ApprovalQuickActions: React.FC<ApprovalQuickActionsProps> = ({ title, onApprove, onReject, className }) => (
  <div className={cn('flex shrink-0 items-center gap-1.5', className)}>
    <Tooltip content="Approve" side="top">
      <button
        type="button"
        aria-label={`Approve ${title}`}
        onClick={onApprove}
        className={cn(ROUND, 'cal-tone-green bg-[var(--ce-bg)] text-[var(--ce-text)] hover:bg-[var(--ce-bg-hover)]')}
      >
        <Check className="h-3.5 w-3.5" strokeWidth={2.4} />
      </button>
    </Tooltip>
    <Tooltip content="Reject" side="top">
      <button
        type="button"
        aria-label={`Reject ${title}`}
        onClick={onReject}
        className={cn(ROUND, 'cal-tone-red bg-muted text-fg-2 hover:bg-[var(--ce-bg)] hover:text-[var(--ce-text)]')}
      >
        <X className="h-3.5 w-3.5" strokeWidth={2.4} />
      </button>
    </Tooltip>
  </div>
);
