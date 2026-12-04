import React from 'react';
import type { ChatMessage } from './mentionBuzzTypes';

export interface SystemMessageRowProps {
  message: ChatMessage;
  isHighlighted?: boolean;
}

/**
 * Centered muted line for server-written `kind === 'system'` messages.
 * Renders without avatar, bubble chrome, or hover actions.
 */
export const SystemMessageRow: React.FC<SystemMessageRowProps> = ({
  message,
  isHighlighted = false,
}) => {
  return (
    <div
      data-testid="system-message-row"
      data-message-id={message.id}
      className={`flex justify-center py-1 px-4 ${
        isHighlighted ? 'rounded-md ring-2 ring-primary/60' : ''
      }`}
    >
      <span className="max-w-md text-center text-xs text-muted-foreground leading-relaxed">
        {message.body}
      </span>
    </div>
  );
};
