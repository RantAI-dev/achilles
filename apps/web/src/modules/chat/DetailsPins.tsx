import React from 'react';
import type { Message } from '../../api/clients/chat';
import { voiceSeconds } from '../../lib/voiceMessage';
import { formatConversationListTime } from './chatHelpers';
import { attachmentSnippet } from './state/quoteReply';
import { VoicePreview } from './VoicePreview';

const SHOWN = 3;

interface DetailsPinsProps {
  pins: readonly Message[];
  nameOf: (userId: string) => string;
  timeZone: string;
  onJump?: (messageId: string) => void;
  onShowAll?: () => void;
  /** Guests only read the pins, and an archived room's pins cannot change, so a short list has nothing more. */
  canManage: boolean;
  /** The pins could not be loaded; shown instead of an empty section, with a retry. */
  failed?: boolean;
  onRetry?: () => void;
}

/** The newest pinned messages in the Details panel; nothing when the room has none. */
/** Only a voice message is worded by its attachment here; every other attachment stays "Attachment". */
function pinnedVoiceSnippet(attachments: readonly { contentType: string; filename: string }[]): string {
  return attachments.length === 1 && voiceSeconds(attachments[0]) !== null ? attachmentSnippet(attachments) : '';
}

export const DetailsPins: React.FC<DetailsPinsProps> = ({
  pins,
  nameOf,
  timeZone,
  onJump,
  onShowAll,
  canManage,
  failed = false,
  onRetry,
}) => {
  if (failed && pins.length === 0) {
    return (
      <section>
        <h3 className="mb-1.5 text-[13px] font-medium text-muted-foreground">Pinned</h3>
        <p role="status" className="text-[13.5px] text-muted-foreground">
          Couldn't load the pinned messages.{' '}
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="cursor-pointer rounded font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              Try again
            </button>
          )}
        </p>
      </section>
    );
  }
  if (pins.length === 0) return null;
  return (
    <section>
      <h3 className="mb-1.5 text-[13px] font-medium text-muted-foreground">Pinned</h3>
      <ul aria-label="Pinned messages" className="space-y-1.5">
        {pins.slice(0, SHOWN).map((pin) => (
          <li key={pin.id}>
            <button
              type="button"
              onClick={() => onJump?.(pin.id)}
              className="block w-full cursor-pointer rounded-xl bg-muted px-3 py-2.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-brand-soft-2"
            >
              <span className="block text-xs text-muted-foreground tabular-nums">
                {nameOf(pin.senderId)} · {formatConversationListTime(pin.createdAt, timeZone)}
              </span>
              <span className="mt-0.5 line-clamp-3 text-[13.5px] break-words text-foreground">
                {pin.body.trim() || <VoicePreview text={pinnedVoiceSnippet(pin.attachments) || 'Attachment'} />}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {onShowAll && (canManage || pins.length > SHOWN) && (
        <button
          type="button"
          onClick={onShowAll}
          className="mt-1.5 cursor-pointer rounded text-[13px] font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {pins.length > SHOWN ? 'Show all pinned' : 'Manage pinned'}
        </button>
      )}
    </section>
  );
};
