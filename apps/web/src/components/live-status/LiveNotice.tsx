import React from 'react';
import { X } from 'lucide-react';
import { Button } from '../ui/button';

/** A bar above a live document: what happened and what may be done about it. */
export const LiveNotice: React.FC<{
  /** Null leaves the buttons alone, after the text was dismissed. */
  text: React.ReactNode | null;
  children?: React.ReactNode;
  onDismiss?: () => void;
}> = ({ text, children, onDismiss }) => (
  <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-muted/40 px-4 py-2 text-sm text-foreground">
    {text !== null && (
      <p role="alert" className="min-w-48 flex-1">
        {text}
      </p>
    )}
    {children}
    {text !== null && onDismiss && (
      <Button type="button" variant="ghost" size="icon" className="h-7 w-7" aria-label="Dismiss" onClick={onDismiss}>
        <X className="h-4 w-4" />
      </Button>
    )}
  </div>
);
