import React, { useState } from 'react';
import { cn } from '../../lib/cn';
import { AchillesCharacter } from './AchillesCharacter';

/** One run of both loops (1.4 s ring, 1.2 s eyes) that ends where it started. */
const CYCLE_MS = 8_400;

/**
 * The app's one page loader. Every step before a page is ready (session, module code, its data) shows
 * this, and each one starts at the phase the clock is at, so a hand-over looks like one loader that kept
 * running. The label is for screen readers only: a visible one would change between the steps.
 */
export const AchillesLoader: React.FC<{ label: string; className?: string }> = ({ label, className }) => {
  const [phase] = useState(() => `-${Math.round(performance.now() % CYCLE_MS)}ms`);
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn('flex select-none items-center justify-center', className)}
      style={{ '--ac-phase': phase } as React.CSSProperties}
    >
      <AchillesCharacter mood="loading" className="w-16" />
      <span className="sr-only">{label}</span>
    </div>
  );
};
