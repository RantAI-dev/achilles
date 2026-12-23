import React, { useEffect, useState } from 'react';
import { Inbox as InboxIcon } from 'lucide-react';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import type { ApprovalRequest, UserProfile } from '../../types/achilles';
import { HomeCard, HomeEmpty, ROW_BASE } from './homeUi';
import type { InboxItem } from './useHomeInbox';
import { toneClass, toneForSeed } from '../../lib/calendarTone';
import { HomeInboxPeek } from './HomeInboxPeek';
import { ApprovalQuickActions } from '../approvals/ApprovalQuickActions';
import { HomeRequestRows } from './HomeRequestRows';
import type { HomeRequestsView } from './useHomeRequests';

type Filter = 'all' | 'mentions' | 'approvals';

/** Rows shown on "All": approvals first, then the rest by recency. */
const MAX_ROWS = 6;

interface HomeInboxProps {
  approvals: ApprovalRequest[];
  items: InboxItem[];
  getUser: (id: string) => UserProfile;
  onOpenApproval: (id: string) => void;
  onDecide: (id: string, decision: 'approved' | 'rejected') => void;
  /** Narrow widget: four rows and no filter. */
  compact?: boolean;
  /** Authoritative API Requests inbox; absent on the demo door. */
  apiRequests?: HomeRequestsView;
}

const seenKey = (i: InboxItem) => `${i.id}@${i.version}`;

const sub = 'text-[12.5px] text-fg-3 truncate';

export const HomeInbox: React.FC<HomeInboxProps> = ({ approvals, items, getUser, onOpenApproval, onDecide, compact = false, apiRequests }) => {
  const maxRows = compact ? 4 : MAX_ROWS;
  const [filter, setFilter] = useState<Filter>('all');
  const [peekId, setPeekId] = useState<string | null>(null);
  // Chat read state comes back from the server a moment later; show it as read right away.
  // Keyed by the last message, so a new message in an opened chat shows as unread again.
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const peek = items.find((i) => i.id === peekId) ?? null;
  const openPeek = (i: InboxItem) => {
    setPeekId(i.id);
    if (i.unread) i.setRead(true);
    setSeen((prev) => new Set(prev).add(seenKey(i)));
  };
  // A message that lands while its chat is open in the peek has been seen too.
  useEffect(() => {
    if (!peek || peek.app !== 'Chat') return;
    if (peek.unread) peek.setRead(true);
    setSeen((prev) => (prev.has(seenKey(peek)) ? prev : new Set(prev).add(seenKey(peek))));
  }, [peek]);
  const isUnread = (i: InboxItem) => i.unread && !(i.app === 'Chat' && seen.has(seenKey(i)));

  const apiMode = apiRequests?.mode === 'api';
  const showRequests = apiMode && filter !== 'mentions';
  const requestLimit =
    filter === 'all' ? Math.max(0, maxRows - approvals.length) : undefined;
  const apiReadyRows =
    showRequests && apiRequests && apiRequests.status === 'ready'
      ? apiRequests.apiRequests.slice(0, requestLimit)
      : [];
  const shownApprovals = filter === 'mentions' ? [] : filter === 'all' ? approvals.slice(0, maxRows) : approvals;
  const rest = filter === 'approvals' ? [] : filter === 'mentions' ? items.filter((i) => i.kind !== 'mail') : items;
  const reserved = filter === 'all' ? shownApprovals.length + apiReadyRows.length : 0;
  const shownRest = filter === 'all' ? rest.slice(0, Math.max(0, maxRows - reserved)) : rest;
  const requestsBlocking = Boolean(showRequests && apiRequests && apiRequests.status !== 'ready');
  const requestsPresent = Boolean(
    showRequests && apiRequests && (apiReadyRows.length > 0 || apiRequests.hasNextPage),
  );
  const empty = !requestsBlocking && !requestsPresent && shownApprovals.length + shownRest.length === 0;

  return (
    <HomeCard
      title="Inbox"
      icon={InboxIcon}
      action={
        compact ? undefined : <SegmentedControl<Filter>
          size="sm"
          value={filter}
          onValueChange={setFilter}
          ariaLabel="Filter inbox"
          className="h-7 border-0 bg-muted"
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
                <ApprovalQuickActions
                  title={a.title}
                  onApprove={() => onDecide(a.id, 'approved')}
                  onReject={() => onDecide(a.id, 'rejected')}
                />
              </div>
            );
          })}
        {showRequests && apiRequests ? (
          <HomeRequestRows
            view={apiRequests}
            limit={requestLimit}
            empty={filter === 'approvals' ? 'You’re all caught up on approvals.' : 'No requests waiting.'}
            onOpen={(id) => apiRequests.openRequest(id)}
            onRetry={apiRequests.retryRequests}
            onLoadMore={apiRequests.fetchNextPageRequests}
            showLoadMore={filter === 'approvals' || (apiReadyRows.length > 0 && apiReadyRows.length <= (requestLimit ?? maxRows))}
          />
        ) : null}
        {shownRest.map((i) => (
          <button
            key={i.id}
            type="button"
            onClick={() => openPeek(i)}
            className={cn(ROW_BASE, 'w-[calc(100%+1rem)] min-h-[60px] cursor-pointer py-2.5 pr-3 text-left outline-none focus-visible:bg-hover')}
          >
            {i.user ? (
              <UserAvatar user={i.user} size="sm" className="[&>div]:h-8 [&>div]:w-8 [&>div]:text-xs" />
            ) : (
              <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[color-mix(in_oklab,var(--ce-bar)_30%,var(--card))] text-xs font-semibold text-[var(--ce-text)] ${toneClass(toneForSeed(i.sender))}`}>{i.initials}</span>
            )}
            <div className="min-w-0 flex-1">
              {/* Unread reads bold, read reads regular and quieter, as in Gmail. */}
              <div className={cn('truncate text-sm', isUnread(i) ? 'font-semibold text-foreground' : 'font-normal text-fg-2')}>
                {isUnread(i) && <span className="sr-only">Unread: </span>}
                {i.title}
              </div>
              <div className={sub}>
                <span className={cn(isUnread(i) ? 'font-semibold text-foreground' : 'font-medium text-fg-2')}>
                  {`${i.sender} ·`}
                </span>{' '}
                {i.where}
              </div>
            </div>
            <span className={cn('shrink-0 text-xs tabular-nums', isUnread(i) ? 'font-semibold text-foreground' : 'text-fg-3')}>{i.when}</span>
          </button>
        ))}
        {empty && !showRequests && (
          <HomeEmpty>
            {filter === 'approvals' ? 'You’re all caught up on approvals.' : filter === 'mentions' ? 'No recent mentions.' : 'Your inbox is clear.'}
          </HomeEmpty>
        )}
      </div>
      <HomeInboxPeek item={peek} onClose={() => setPeekId(null)} />
    </HomeCard>
  );
};
