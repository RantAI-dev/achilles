import React from 'react';
import { AchillesCharacter, type AchillesMood } from '../../components/ui/AchillesCharacter';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/cn';

interface ChatNoticeProps {
  mood: AchillesMood;
  title: string;
  description?: string;
  /** Adds "Try again" and announces the notice as an alert. */
  onRetry?: () => void;
  size?: 'sm' | 'md';
  className?: string;
}

/** One quiet notice for a place in Chat with nothing to show yet: the character, what happened, what to do. */
export const ChatNotice: React.FC<ChatNoticeProps> = ({
  mood,
  title,
  description,
  onRetry,
  size = 'md',
  className,
}) => (
  <div
    role={onRetry ? 'alert' : undefined}
    className={cn('flex flex-col items-center text-center', className)}
  >
    <AchillesCharacter mood={mood} className={size === 'sm' ? 'mb-3 w-14' : 'mb-4 w-20'} />
    <p className={cn('text-balance font-medium text-foreground', size === 'sm' ? 'text-sm' : 'text-base')}>{title}</p>
    {description && (
      <p className="mt-1 max-w-xs text-balance text-sm text-muted-foreground">{description}</p>
    )}
    {onRetry && (
      <Button type="button" variant="outline" size="sm" className="mt-4" onClick={onRetry}>
        Try again
      </Button>
    )}
  </div>
);
