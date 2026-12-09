import React, { useState } from 'react';
import { Check } from 'lucide-react';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/cn';
import type { ApprovalRequest, UserProfile } from '../../types/achilles';
import { HomeCard, HomeEmpty, ROW_BASE } from './homeUi';
import type { InboxItem } from './useHomeInbox';

type Filter = 'all' | 'mentions' | 'approvals';

/** Rows shown on "All": approvals first, then the rest by recency. */
const MAX_ROWS = 6;

interface HomeInboxProps {
  approvals: ApprovalRequest[];
  items: InboxItem[];
  getUser: (id: string) => UserProfile;
  onOpenApproval: (id: string) => void;
  onDecide: (id: string, decision: 'approved' | 'rejected') => void;
}

const sub = 'text-[12.5px] text-fg-3 truncate';

export const HomeInbox: React.FC<HomeInboxProps> = ({ approvals, items, getUser, onOpenApproval, onDecide }) => {
  const [filter, setFilter] = useState<Filter>('all');

  const shownApprovals = filter === 'mentions' ? [] : filter === 'all' ? approvals.slice(0, MAX_ROWS) : approvals;
  const rest = filter === 'approvals' ? [] : filter === 'mentions' ? items.filter((i) => i.kind !== 'mail') : items;
  const shownRest = filter === 'all' ? rest.slice(0, Math.max(0, MAX_ROWS - shownApprovals.length)) : rest;
  const empty = shownApprovals.length + shownRest.length === 0;

  return (
    <HomeCard
      title="Inbox"
      action={
        <SegmentedControl<Filter>
          size="sm"
          value={filter}
          onValueChange={setFilter}
          ariaLabel="Filter inbox"
          className="h-7 rounded-full border-0 bg-muted [&_button]:rounded-full"
          options={[
            { value: 'all', label: 'All' },
            { value: 'mentions', label: 'Mentions' },
            { value: 'approvals', label: 'Approvals' },
          ]}
        />
      }
    >
      <div>
        {shownApprovals.map((a) => {
            const who = getUser(a.requesterId);
            return (
              <div key={a.id} className={cn(ROW_BASE, 'min-h-[60px] py-2.5 pr-3')}>
                <UserAvatar user={who} size="sm" className="[&>div]:h-8 [&>div]:w-8 [&>div]:text-xs" />
                <button
                  type="button"
                  onClick={() => onOpenApproval(a.id)}
                  className="min-w-0 flex-1 text-left outline-none cursor-pointer focus-visible:underline"
                >
                  <div className="truncate text-sm font-medium text-foreground">
                    {a.title}
                  </div>
                  <div className={sub}>
                    <span className="font-medium text-fg-2">Approval</span> · {a.code}
                  </div>
                </button>
                <div className="flex shrink-0 gap-1">
                  <Button variant="secondary" size="sm" className="h-7 rounded-full bg-brand-soft px-3 text-brand-text hover:bg-brand-soft-2" onClick={() => onDecide(a.id, 'approved')}>
                    <Check className="h-3.5 w-3.5" />
                    Approve
                  </Button>
                  <Button variant="ghost" size="sm" className="h-7 rounded-full px-3" onClick={() => onDecide(a.id, 'rejected')}>
                    Reject
                  </Button>
                </div>
              </div>
            );
          })}
        {shownRest.map((i) => (
          <button
            key={i.id}
            type="button"
            onClick={i.open}
            className={cn(ROW_BASE, 'w-[calc(100%-1rem)] min-h-[60px] cursor-pointer py-2.5 pr-3 text-left outline-none focus-visible:bg-hover')}
          >
            {i.user ? (
              <UserAvatar user={i.user} size="sm" className="[&>div]:h-8 [&>div]:w-8 [&>div]:text-xs" />
            ) : (
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold text-fg-2">{i.initials}</span>
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                {i.unread && <span aria-label="Unread" className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand" />}
                <span className="truncate">{i.title}</span>
              </div>
              <div className={sub}>
                <span className="font-medium text-fg-2">{i.sender} ·</span> {i.where}
              </div>
            </div>
            <span className="shrink-0 text-xs tabular-nums text-fg-3">{i.when}</span>
          </button>
        ))}
        {empty && (
          <HomeEmpty>
            {filter === 'approvals' ? 'You’re all caught up on approvals.' : filter === 'mentions' ? 'No recent mentions.' : 'Your inbox is clear.'}
          </HomeEmpty>
        )}
      </div>
    </HomeCard>
  );
};
