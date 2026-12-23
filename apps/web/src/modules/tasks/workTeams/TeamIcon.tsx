import React from 'react';
import { cn } from '../../../lib/cn';
import { teamVisual } from './teamVisual';

/** The same icon on its tint, for rows and page headers that name the team. */
export const TeamTile: React.FC<{ name: string; className?: string }> = ({ name, className }) => {
  const { Icon, tone } = teamVisual(name);
  return (
    <span
      aria-hidden="true"
      className={cn(tone, 'grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-[var(--ce-bg)] text-[var(--ce-text)]', className)}
    >
      <Icon className="h-4 w-4" />
    </span>
  );
};

/** The team's icon in its own colour, the same one its work shows in a list. */
export const TeamIcon: React.FC<{ name: string; className?: string }> = ({ name, className = 'h-4 w-4' }) => {
  const { Icon, tone } = teamVisual(name);
  return (
    <span className={cn(tone, 'inline-flex shrink-0 text-[var(--ce-mark)]')} aria-hidden="true">
      <Icon className={className} />
    </span>
  );
};
