import React from 'react';
import { MessageSquare } from 'lucide-react';
import { formatConversationListTime } from './chatHelpers';

export interface ThreadSummaryProps {
  replyCount: number;
  lastReplyAt: string | null;
  timeZone: string;
  onOpen: () => void;
  className?: string;
}

/**
 * Compact thread reply summary displayed beneath a root message bubble when replyCount > 0.
 */
export const ThreadSummary: React.FC<ThreadSummaryProps> = ({
  replyCount,
  lastReplyAt,
  timeZone,
  onOpen,
  className = '',
}) => {
  if (replyCount <= 0) return null;

  const countLabel = replyCount === 1 ? '1 reply' : `${replyCount} replies`;
  const timeLabel = formatConversationListTime(lastReplyAt, timeZone);

  return (
    <button
      type="button"
      onClick={onOpen}
      className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[13px] font-medium text-link cursor-pointer select-none transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 motion-reduce:transition-none ${className}`}
    >
      <MessageSquare className="h-3.5 w-3.5 shrink-0" />
      <span className="tabular-nums">{countLabel}</span>
      {timeLabel && (
        <span className="text-xs font-normal text-muted-foreground tabular-nums">{timeLabel}</span>
      )}
    </button>
  );
};
