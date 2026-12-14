import React from 'react';
import { Image as ImageIcon, LayoutTemplate, Paperclip } from 'lucide-react';
import type { QuotedMessage } from '../../api/clients/chat';
import { readablePreview } from '../../lib/voiceMessage';
import { VoicePreview } from './VoicePreview';

interface QuoteBlockProps {
  quoted: QuotedMessage;
  /** Overrides the stored sender name (a pending bubble resolves it from the roster). */
  senderName?: string;
  /** Present only when jumping is possible: the quote renders as a button. */
  onJump?: () => void;
}

/**
 * The quote summary above a bubble body (W2-17). The server computed `quoted` for this reader;
 * an unavailable quote renders as plain text and never reacts to clicks.
 */
export const QuoteBlock: React.FC<QuoteBlockProps> = ({ quoted, senderName, onJump }) => {
  if (!quoted.isAvailable) {
    return (
      <div
        data-testid="quote-block"
        data-available="false"
        className="mb-1.5 max-w-full min-w-0 rounded-md border-l-2 border-border bg-background/60 px-2 py-1.5 text-xs text-muted-foreground"
      >
        Message unavailable
      </div>
    );
  }

  const isCard = quoted.kind === 'card';
  const hasAttachments = (quoted.attachmentCount ?? 0) > 0;
  const snippet = quoted.snippet ?? '';
  // A voice message has its own mic beside the words.
  const isVoice = !isCard && hasAttachments && readablePreview(snippet) !== snippet;
  const Icon = isCard
    ? LayoutTemplate
    : hasAttachments && !isVoice
      ? quoted.attachmentKind === 'image'
        ? ImageIcon
        : Paperclip
      : null;

  const content = (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 truncate text-xs font-semibold text-foreground">
          {senderName ?? quoted.senderDisplayName ?? ''}
        </span>
        {Icon && <Icon className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
      </span>
      {snippet && (
        <span className="mt-0.5 block line-clamp-2 break-words text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]">
          <VoicePreview text={snippet} />
        </span>
      )}
    </>
  );

  const shellClass =
    'block max-w-full min-w-0 rounded-md border-l-2 border-primary/50 bg-background/60 px-2 py-1.5 text-left';

  if (!onJump) {
    return (
      <div data-testid="quote-block" data-available="true" className={`${shellClass} mb-1.5`}>
        {content}
      </div>
    );
  }

  return (
    <button
      type="button"
      data-testid="quote-block"
      data-available="true"
      onClick={onJump}
      title="Jump to quoted message"
      className={`${shellClass} mb-1.5 w-full cursor-pointer transition-[background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40`}
    >
      {content}
    </button>
  );
};
