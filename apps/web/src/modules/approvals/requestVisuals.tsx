import React from 'react';
import {
  Inbox,
  KeyRound,
  Lightbulb,
  ShoppingBag,
  Sun,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '../../lib/cn';
import { SERVICE_META, type RequestService, type RequestView } from './requestsTypes';

const SERVICE_ICON: Record<RequestService, { Icon: LucideIcon; tone: string }> = {
  work: { Icon: Inbox, tone: 'cal-tone-blue' },
  purchase: { Icon: ShoppingBag, tone: 'cal-tone-purple' },
  leave: { Icon: Sun, tone: 'cal-tone-orange' },
  access: { Icon: KeyRound, tone: 'cal-tone-blue' },
  feedback: { Icon: Lightbulb, tone: 'cal-tone-yellow' },
};

export const ServiceIcon: React.FC<{
  service: RequestService;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}> = ({ service, size = 'md', className }) => {
  const { Icon, tone } = SERVICE_ICON[service];
  const dims =
    size === 'sm'
      ? 'h-6 w-6 rounded-md [&>svg]:h-3.5 [&>svg]:w-3.5'
      : size === 'lg'
        ? 'h-10 w-10 rounded-xl [&>svg]:h-5 [&>svg]:w-5'
        : 'h-8 w-8 rounded-lg [&>svg]:h-4 [&>svg]:w-4';
  return (
    <span
      className={cn(
        tone,
        'inline-flex shrink-0 items-center justify-center bg-[var(--ce-bg)] text-[var(--ce-text)]',
        dims,
        className
      )}
      aria-hidden="true"
    >
      <Icon />
    </span>
  );
};

export const StatusPill: React.FC<{
  label: string;
  tone: string;
  className?: string;
}> = ({ label, tone, className }) => (
  <span
    className={cn(
      tone,
      'inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-full bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)]',
      className
    )}
  >
    <span className="truncate">{label}</span>
  </span>
);

const DECISION_LABEL: Record<RequestView['decision'], string> = {
  pending: 'Pending',
  changes_requested: 'Changes requested',
  needs_info: 'Revision requested',
  accepted: 'Accepted',
  declined: 'Declined',
  duplicate: 'Duplicate',
  approved: 'Approved',
  rejected: 'Rejected',
  routed: 'Routed to Discovery',
};

export const DECISION_TONE: Record<RequestView['decision'], string> = {
  pending: 'cal-tone-orange',
  changes_requested: 'cal-tone-orange',
  needs_info: 'cal-tone-orange',
  accepted: 'cal-tone-green',
  declined: 'cal-tone-red',
  duplicate: 'cal-tone-gray',
  approved: 'cal-tone-green',
  rejected: 'cal-tone-red',
  routed: 'cal-tone-blue',
};

export function decisionText(view: RequestView): string {
  if (view.decision === 'pending') {
    return view.kind === 'approval' ? 'Waiting for approval' : 'Waiting for triage';
  }
  return DECISION_LABEL[view.decision];
}

function fulfillmentText(view: RequestView): { label: string; tone: string } | null {
  if (view.decision === 'approved') {
    if (view.fulfillment.required) {
      if (view.fulfillment.status === 'pending') {
        return { label: 'Pending fulfillment', tone: 'cal-tone-orange' };
      }
      if (view.fulfillment.status === 'in_progress') {
        return { label: 'In progress', tone: 'cal-tone-blue' };
      }
      if (view.fulfillment.status === 'resolved') {
        return { label: 'Resolved', tone: 'cal-tone-green' };
      }
      return null;
    }
    if (view.service === 'leave') {
      return { label: 'Resolved', tone: 'cal-tone-green' };
    }
    return null;
  }
  if (view.decision === 'accepted') {
    if (view.resultProgress === 'in_progress') {
      return { label: 'In progress', tone: 'cal-tone-blue' };
    }
    if (view.resultProgress === 'resolved') {
      return { label: 'Resolved', tone: 'cal-tone-green' };
    }
  }
  return null;
}

export const RequestStatusBadges: React.FC<{
  view: RequestView;
  className?: string;
}> = ({ view, className }) => {
  const fulfillment = fulfillmentText(view);
  return (
    <span className={cn('inline-flex flex-wrap items-center gap-1.5', className)}>
      <StatusPill label={decisionText(view)} tone={DECISION_TONE[view.decision]} />
      {fulfillment && <StatusPill label={fulfillment.label} tone={fulfillment.tone} />}
    </span>
  );
};

export function serviceLabel(service: RequestService): string {
  return SERVICE_META[service].label;
}

export function statusSummaryText(view: RequestView): string {
  const parts = [decisionText(view)];
  const fulfillment = fulfillmentText(view);
  if (fulfillment) parts.push(fulfillment.label);
  return parts.join(' · ');
}
