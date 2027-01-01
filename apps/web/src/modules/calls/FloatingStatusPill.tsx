import React from 'react';
import { PhoneOff } from 'lucide-react';
import { Button } from '../../components/ui/button';
import type { CallCorner } from './state/callView';

const CORNER_CLASS: Record<CallCorner, string> = {
  tl: 'top-4 left-4',
  tr: 'top-4 right-4',
  bl: 'bottom-4 left-4',
  br: 'bottom-4 right-4',
};

export interface FloatingStatusPillProps {
  /** The status line, for example "Connecting…" or "Waiting to be let in". */
  statusText: string;
  /** A secondary line beside the status, such as the meeting title. */
  title?: string;
  /** The primary action beside Leave, such as Rejoin or Back to meeting. Rendered by the caller. */
  primary?: React.ReactNode;
  /** Accessible name of the leave button. */
  leaveLabel: string;
  /** Visible text of the leave button; defaults to the accessible name. */
  leaveText?: string;
  onLeave: () => void;
  /** Section name for assistive technology. */
  ariaLabel: string;
  corner?: CallCorner;
  /** Extra bottom clearance in px, applied only at a bottom corner. */
  bottomInset?: number;
  /** Announced to assistive technology without showing. */
  errorMessage?: string | null;
}

/** The compact pill a call or meeting shows while it is not connected yet. */
export const FloatingStatusPill: React.FC<FloatingStatusPillProps> = ({
  statusText,
  title,
  primary,
  leaveLabel,
  leaveText,
  onLeave,
  ariaLabel,
  corner = 'br',
  bottomInset = 0,
  errorMessage,
}) => (
  <section
    aria-label={ariaLabel}
    style={bottomInset > 0 && (corner === 'bl' || corner === 'br') ? { bottom: bottomInset } : undefined}
    className={`fixed z-40 flex max-w-[calc(100vw-2rem)] flex-wrap items-center gap-3 rounded-full border border-border bg-card px-4 py-2 shadow-lg ${CORNER_CLASS[corner]}`}
  >
    <span className="text-sm text-muted-foreground">{statusText}</span>
    {title && <span className="max-w-40 truncate text-sm text-foreground">{title}</span>}
    {primary}
    <Button variant="destructive" size="sm" aria-label={leaveLabel} onClick={onLeave}>
      <PhoneOff className="h-3.5 w-3.5" />
      {leaveText ?? leaveLabel}
    </Button>
    {errorMessage && <span className="sr-only">{errorMessage}</span>}
  </section>
);
