import React from 'react';
import { MessageSquare, Pin, Smile } from 'lucide-react';
import { chatFeatures } from './chatFeatures';

interface MessageHoverToolbarProps {
  isSelf: boolean;
  onReply?: () => void;
  onReact?: () => void;
  onPin?: () => void;
}

export const MessageHoverToolbar: React.FC<MessageHoverToolbarProps> = ({
  isSelf,
  onReply,
  onReact,
  onPin,
}) => {
  if (!chatFeatures.threads && !chatFeatures.reactions && !chatFeatures.pins) {
    return null;
  }

  return (
    <div
      className={`absolute -top-3 z-10 inline-flex items-center gap-0.5 rounded-lg border border-border bg-popover p-0.5 shadow-sm opacity-0 pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/bubble:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-hover/bubble:pointer-events-auto group-focus-within/bubble:opacity-100 group-focus-within/bubble:pointer-events-auto transition-opacity duration-[120ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none ${
        isSelf ? 'right-2' : 'left-2'
      }`}
    >
      {chatFeatures.reactions && (
        <button
          type="button"
          onClick={onReact}
          aria-label="React"
          className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
        >
          <Smile className="h-3.5 w-3.5" />
        </button>
      )}
      {chatFeatures.threads && (
        <button
          type="button"
          onClick={onReply}
          aria-label="Reply in thread"
          className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
        >
          <MessageSquare className="h-3.5 w-3.5" />
        </button>
      )}
      {chatFeatures.pins && (
        <button
          type="button"
          onClick={onPin}
          aria-label="Pin message"
          className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
        >
          <Pin className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
};
