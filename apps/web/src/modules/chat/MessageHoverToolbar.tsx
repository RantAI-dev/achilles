import React, { useState } from 'react';
import { CheckSquare, Link2, MessageSquare, Pin, Reply, Smile, Zap } from 'lucide-react';
import { Tooltip } from '../../components/ui/tooltip';
import { chatFeatures } from './chatFeatures';
import { useRoomArchived } from './ArchivedRoom';
import type { MessageKind } from './mentionBuzzTypes';
import { ReactionPicker } from './ReactionPicker';

/**
 * Beside the hovered bubble, in the empty space of the row, aligned with its top edge (Lark style),
 * so it overlaps no bubble. Below `lg`, or in a timeline narrower than 720px (Details open on a
 * laptop), the row has too little free space for the bar, so it sits in the hovered bubble's own
 * top-right corner instead and the bubble keeps its full width. It never sits on the bubble above (W2-21).
 */
function placementClass(isSelf: boolean): string {
  return isSelf
    ? 'top-1 right-1 lg:@min-[720px]/timeline:top-0 lg:@min-[720px]/timeline:right-full lg:@min-[720px]/timeline:pr-1.5'
    : 'top-1 right-1 lg:@min-[720px]/timeline:top-0 lg:@min-[720px]/timeline:left-full lg:@min-[720px]/timeline:pl-1.5';
}

export interface MessageHoverToolbarProps {
  isSelf: boolean;
  messageKind?: MessageKind;
  canReply?: boolean;
  canPin?: boolean;
  canBuzz?: boolean;
  isPinned?: boolean;
  /** Quoting the message in the composer (W2-17); offered wherever sending is allowed. */
  canQuote?: boolean;
  selectedEmojis?: ReadonlySet<string>;
  onReply?: () => void;
  onQuote?: () => void;
  onSelectEmoji?: (emoji: string) => void;
  onPin?: () => void;
  onBuzz?: () => void;
  onCreateWork?: () => void;
  onLinkExistingWork?: () => void;
  workDisabledReason?: string;
}

export const MessageHoverToolbar: React.FC<MessageHoverToolbarProps> = ({
  isSelf,
  messageKind = 'text',
  canReply = true,
  canPin = true,
  canBuzz = false,
  isPinned = false,
  canQuote = false,
  selectedEmojis,
  onReply,
  onQuote,
  onSelectEmoji,
  onPin,
  onBuzz,
  onCreateWork,
  onLinkExistingWork,
  workDisabledReason,
}) => {
  const [pickerOpen, setPickerOpen] = useState(false);
  // An archived room refuses every write here (docs/chat.md "W2-10 additions"), so none is offered.
  const archived = useRoomArchived();

  const isSystem = messageKind === 'system';
  const showReactions = chatFeatures.reactions && !isSystem && !archived;
  const showThreads = chatFeatures.threads && canReply && !isSystem && !archived;
  const showQuote = canQuote && !isSystem && !archived;
  const showPins = chatFeatures.pins && canPin && !isSystem && !archived;
  const showBuzz = Boolean(canBuzz && isSelf && !isSystem && !archived);
  const showWork = Boolean((onCreateWork || onLinkExistingWork || workDisabledReason) && !isSystem && !archived);

  if (!showReactions && !showThreads && !showQuote && !showPins && !showBuzz && !showWork) {
    return null;
  }

  const visibilityClass = pickerOpen
    ? 'opacity-100 pointer-events-auto'
    : 'opacity-0 pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/bubble:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-hover/bubble:pointer-events-auto group-has-focus-visible/bubble:opacity-100 group-has-focus-visible/bubble:pointer-events-auto';

  return (
    // The gap beside the bubble is padding, not margin, so the pointer stays inside the bubble's
    // hover on its way to the bar instead of losing it in the gap.
    <div
      className={`absolute z-10 w-max transition-opacity duration-[120ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none ${visibilityClass} ${placementClass(isSelf)}`}
    >
      <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-popover p-0.5 shadow-sm">
      {showReactions && (
        <ReactionPicker
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          selectedEmojis={selectedEmojis}
          side="top"
          align={isSelf ? 'end' : 'start'}
          onSelect={(emoji) => onSelectEmoji?.(emoji)}
          trigger={
            <button
              type="button"
              aria-label="React"
              title="React"
              className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <Smile className="h-3.5 w-3.5" />
            </button>
          }
        />
      )}
      {showQuote && (
        <Tooltip content="Reply" side="top">
          <button
            type="button"
            onClick={onQuote}
            aria-label="Reply"
            className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <Reply className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
      {showThreads && (
        <Tooltip content="Reply in thread" side="top">
          <button
            type="button"
            onClick={onReply}
            aria-label="Reply in thread"
            className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <MessageSquare className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
      {showPins && (
        <Tooltip content={isPinned ? 'Unpin message' : 'Pin message'} side="top">
          <button
            type="button"
            onClick={onPin}
            aria-label={isPinned ? 'Unpin message' : 'Pin message'}
            aria-pressed={isPinned}
            className={`h-6 w-6 inline-flex items-center justify-center rounded-md transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
              isPinned
                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : 'text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground'
            }`}
          >
            <Pin className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
      {showWork && (
        <>
          <Tooltip content={workDisabledReason ?? 'Create work'} side="top">
            <button
              type="button"
              onClick={onCreateWork}
              disabled={!onCreateWork}
              aria-label="Create work"
              title={onCreateWork ? 'Create work' : workDisabledReason}
              className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40 disabled:pointer-events-none"
            >
              <CheckSquare className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <Tooltip content={workDisabledReason ?? 'Link existing work'} side="top">
            <button
              type="button"
              onClick={onLinkExistingWork}
              disabled={!onLinkExistingWork}
              aria-label="Link existing work"
              title={onLinkExistingWork ? 'Link existing work' : workDisabledReason}
              className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-40 disabled:pointer-events-none"
            >
              <Link2 className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </>
      )}
      {showBuzz && (
        <Tooltip content="Buzz" side="top">
          <button
            type="button"
            onClick={onBuzz}
            aria-label="Buzz"
            className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-amber-500/15 [@media(hover:hover)_and_(pointer:fine)]:hover:text-amber-700 dark:[@media(hover:hover)_and_(pointer:fine)]:hover:text-amber-300 transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <Zap className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
      </div>
    </div>
  );
};
