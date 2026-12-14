import React from 'react';
import { X } from 'lucide-react';
import type { QuoteReplyTarget } from './state/quoteReply';
import { VoicePreview } from './VoicePreview';

interface QuoteReplyBarProps {
  target: QuoteReplyTarget;
  onCancel: () => void;
}

/** The bar above the composer input while a quote reply is pending (W2-17). */
export const QuoteReplyBar: React.FC<QuoteReplyBarProps> = ({ target, onCancel }) => {
  return (
    <div
      data-testid="quote-reply-bar"
      className="mb-1.5 flex min-w-0 items-center gap-2 rounded-[18px] bg-background py-1 pl-3 pr-1.5"
    >
      <span className="shrink-0 text-xs font-semibold text-foreground">
        Reply to {target.senderName}
      </span>
      {target.snippet && (
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          <VoicePreview text={target.snippet} />
        </span>
      )}
      <button
        type="button"
        aria-label="Cancel reply"
        onClick={onCancel}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          // Stopped here so the thread panel and the room keep their Esc (W2-17).
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }}
        className="shrink-0 cursor-pointer rounded p-1 text-muted-foreground transition-[background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};
