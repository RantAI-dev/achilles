import React from 'react';
import { ChevronRight, MessageSquare } from 'lucide-react';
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
      className={`group/thread inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-card px-2.5 py-1 text-xs font-medium text-primary cursor-pointer select-none transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:border-primary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 motion-reduce:transition-none ${className}`}
    >
      <MessageSquare className="h-3.5 w-3.5 shrink-0" />
      <span className="tabular-nums">{countLabel}</span>
      {timeLabel && (
        <>
          <span className="text-muted-foreground" aria-hidden="true">
            ·
          </span>
          <span className="font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
            {timeLabel}
          </span>
        </>
      )}
      <ChevronRight className="h-3.5 w-3.5 text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:group-hover/thread:translate-x-0.5" />
    </button>
  );
};
