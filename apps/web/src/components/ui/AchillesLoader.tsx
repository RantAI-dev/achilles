import React from 'react';
import { cn } from '../../lib/cn';
import { AchillesCharacter } from './AchillesCharacter';

/**
 * The app's one page loader. Every step before a page is ready (session, module code, its data) shows
 * this; the character carries on from step to step, so they look like one loader that kept running.
 * The label is for screen readers only: a visible one would change between the steps.
 */
export const AchillesLoader: React.FC<{ label: string; className?: string }> = ({ label, className }) => (
  <div role="status" aria-live="polite" className={cn('flex select-none items-center justify-center', className)}>
    <AchillesCharacter mood="loading" className="w-[72px]" />
    <span className="sr-only">{label}</span>
  </div>
);
