import React from 'react';
import { Phone, Video } from 'lucide-react';
import { callSystemMessageView } from '../calls/callSystemMessageView';
import type { ChatMessage } from './mentionBuzzTypes';

export interface SystemMessageRowProps {
  message: ChatMessage;
  isHighlighted?: boolean;
  /** The viewer's user id, so a call line reads as the caller or as anyone else. */
  selfUserId: string;
}

/**
 * Centered muted line for server-written `kind === 'system'` messages.
 * Renders without avatar, bubble chrome, or hover actions. A call ended or missed line shows its
 * label and a phone or video icon, built from the payload.
 */
export const SystemMessageRow: React.FC<SystemMessageRowProps> = ({
  message,
  isHighlighted = false,
  selfUserId,
}) => {
  const call = callSystemMessageView(message.system, selfUserId);
  const Icon = call?.media === 'video' ? Video : Phone;
  return (
    <div
      data-testid="system-message-row"
      data-message-id={message.id}
      className={`flex justify-center py-1 px-4 ${
        isHighlighted ? 'rounded-md ring-2 ring-primary/60' : ''
      }`}
    >
      <span className="max-w-md text-center text-xs text-muted-foreground leading-relaxed">
        {call ? (
          <span className="inline-flex items-center gap-1.5" data-testid="call-system-message">
            <Icon aria-hidden="true" className="size-3.5 shrink-0" />
            {call.label}
          </span>
        ) : (
          message.body
        )}
      </span>
    </div>
  );
};
