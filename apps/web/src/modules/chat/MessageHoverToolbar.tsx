import React, { useState } from 'react';
import { MessageSquare, Pin, Smile } from 'lucide-react';
import { Tooltip } from '../../components/ui/tooltip';
import { chatFeatures } from './chatFeatures';
import { ReactionPicker } from './ReactionPicker';

export interface MessageHoverToolbarProps {
  isSelf: boolean;
  canReply?: boolean;
  canPin?: boolean;
  isPinned?: boolean;
  selectedEmojis?: ReadonlySet<string>;
  onReply?: () => void;
  onSelectEmoji?: (emoji: string) => void;
  onPin?: () => void;
}

export const MessageHoverToolbar: React.FC<MessageHoverToolbarProps> = ({
  isSelf,
  canReply = true,
  canPin = true,
  isPinned = false,
  selectedEmojis,
  onReply,
  onSelectEmoji,
  onPin,
}) => {
  const [pickerOpen, setPickerOpen] = useState(false);

  const showReactions = chatFeatures.reactions;
  const showThreads = chatFeatures.threads && canReply;
  const showPins = chatFeatures.pins && canPin;

  if (!showReactions && !showThreads && !showPins) {
    return null;
  }

  const visibilityClass = pickerOpen
    ? 'opacity-100 pointer-events-auto'
    : 'opacity-0 pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/bubble:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-hover/bubble:pointer-events-auto group-focus-within/bubble:opacity-100 group-focus-within/bubble:pointer-events-auto';

  return (
    <div
      className={`absolute -top-3 z-10 inline-flex items-center gap-0.5 rounded-lg border border-border bg-popover p-0.5 shadow-sm transition-opacity duration-[120ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none ${visibilityClass} ${
        isSelf ? 'right-2' : 'left-2'
      }`}
    >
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
    </div>
  );
};
