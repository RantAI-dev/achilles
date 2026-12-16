import React from 'react';
import { ChevronLeft } from 'lucide-react';
import { cn } from '../../lib/cn';
import { PHONE_GLASS } from './phoneRoom';

interface PhoneRoomBarProps {
  backLabel: string;
  onBack: () => void;
  /** The pill in the middle. */
  children?: React.ReactNode;
  /** Buttons in one pill on the right. */
  actions?: React.ReactNode;
}

/**
 * Floating controls at the top of a phone room, its thread, details and pins. No bar behind them.
 * z-20 keeps them over a message's hover bar (z-10), which a pointer can raise under the header.
 */
export const PhoneRoomBar: React.FC<PhoneRoomBarProps> = ({ backLabel, onBack, children, actions }) => (
  <>
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 top-0 z-20 h-[calc(env(safe-area-inset-top)+80px)] bg-linear-to-b from-background from-25% to-transparent"
    />
    <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center gap-2 px-3 pt-[calc(env(safe-area-inset-top)+8px)] *:pointer-events-auto">
      <button
        type="button"
        aria-label={backLabel}
        onClick={onBack}
        className={cn(
          'grid h-11 w-11 shrink-0 cursor-pointer place-items-center rounded-full text-foreground outline-none transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.92] focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none',
          PHONE_GLASS
        )}
      >
        <ChevronLeft aria-hidden="true" className="h-[22px] w-[22px]" />
      </button>
      <div className="pointer-events-none flex min-w-0 flex-1 justify-center *:pointer-events-auto">{children}</div>
      {actions ? (
        <div
          className={cn(
            'flex h-11 shrink-0 items-center rounded-full px-1 empty:invisible empty:w-11 [&_button]:rounded-full [&_button[aria-label^=Start]]:h-11 [&_button[aria-label^=Start]]:w-10 [&_svg]:h-5 [&_svg]:w-5',
            PHONE_GLASS
          )}
        >
          {actions}
        </div>
      ) : (
        <span aria-hidden="true" className="w-11 shrink-0" />
      )}
    </div>
  </>
);

/** Two lines in the middle pill: a name and a short status. A button when it leads somewhere. */
export const PhoneRoomTitle: React.FC<{
  title: string;
  status?: string;
  avatar?: React.ReactNode;
  heading?: 'h1' | 'h2';
  pressed?: boolean;
  onOpen?: () => void;
}> = ({ title, status, avatar, heading: Heading = 'h2', pressed, onOpen }) => (
  <div
    className={cn(
      'relative flex h-11 min-w-0 items-center gap-2 rounded-full pr-4 transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
      onOpen && 'has-[button:active]:scale-[0.97]',
      avatar ? 'pl-1.5' : 'pl-4',
      PHONE_GLASS
    )}
  >
    {avatar && <div className="shrink-0">{avatar}</div>}
    <div className="min-w-0">
      <Heading className="truncate text-[15px] font-semibold leading-[18px] text-foreground">{title}</Heading>
      {status !== undefined && (
        <p data-testid="room-header-status" className="h-4 truncate text-[12.5px] leading-4 text-muted-foreground tabular-nums">
          {status}
        </p>
      )}
    </div>
    {onOpen && (
      <button
        type="button"
        aria-label="Details"
        aria-pressed={pressed}
        onClick={onOpen}
        className="absolute inset-0 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
    )}
  </div>
);
