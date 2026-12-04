import React from 'react';
import { Tooltip } from '../../components/ui/tooltip';
import { useRoomArchived } from './ArchivedRoom';

export interface MessageReaction {
  emoji: string;
  count: number;
  userIds: string[];
}

export interface ReactionBarProps {
  reactions: readonly MessageReaction[];
  selfUserId: string;
  nameOf?: (userId: string) => string;
  onToggle: (emoji: string, reacted: boolean) => void;
  align?: 'start' | 'end';
  className?: string;
}

function formatReactionTooltip(
  reaction: MessageReaction,
  nameOf?: (userId: string) => string
): string {
  const names = reaction.userIds.map((uid) => {
    const resolved = nameOf?.(uid)?.trim();
    return resolved && resolved.length > 0 ? resolved : 'Former member';
  });
  const remaining = Math.max(0, reaction.count - names.length);
  if (names.length === 0) {
    return `${reaction.count} ${reaction.count === 1 ? 'reaction' : 'reactions'}`;
  }
  const MAX_SHOWN = 8;
  const shown = names.slice(0, MAX_SHOWN);
  const overflow = remaining + Math.max(0, names.length - MAX_SHOWN);
  if (overflow > 0) {
    return `${shown.join(', ')} and ${overflow} more`;
  }
  return shown.join(', ');
}

/**
 * Reaction chips rendered under a message bubble. Highlights chips the viewer reacted to and
 * shows a tooltip listing reactor names from the conversation roster.
 */
export const ReactionBar: React.FC<ReactionBarProps> = ({
  reactions,
  selfUserId,
  nameOf,
  onToggle,
  align = 'start',
  className = '',
}) => {
  const archived = useRoomArchived();
  if (reactions.length === 0) return null;

  return (
    <div
      className={`flex flex-wrap items-center gap-1 ${
        align === 'end' ? 'justify-end' : 'justify-start'
      } ${className}`}
      role="group"
      aria-label="Message reactions"
    >
      {reactions.map((reaction) => {
        const reacted = selfUserId.length > 0 && reaction.userIds.includes(selfUserId);
        const tooltip = formatReactionTooltip(reaction, nameOf);
        return (
          <Tooltip key={reaction.emoji} content={tooltip} side="top">
            <button
              type="button"
              aria-pressed={reacted}
              aria-label={`${reaction.emoji} ${reaction.count}, ${tooltip}`}
              disabled={archived}
              onClick={() => onToggle(reaction.emoji, reacted)}
              className={`inline-flex items-center gap-1 h-6 rounded-full border px-2 text-xs leading-none select-none cursor-pointer transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 motion-reduce:transition-none ${
                reacted
                  ? 'border-primary/40 bg-primary/12 text-primary dark:bg-primary/20 dark:border-primary/45'
                  : 'border-border bg-card text-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:border-primary/25'
              }`}
            >
              <span className="text-[13px] leading-none" aria-hidden="true">
                {reaction.emoji}
              </span>
              <span className="font-mono text-[11px] font-medium tabular-nums">
                {reaction.count}
              </span>
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
};
