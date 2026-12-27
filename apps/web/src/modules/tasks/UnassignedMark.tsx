import React from 'react';
import { User } from 'lucide-react';
import { cn } from '../../lib/cn';

export const UNASSIGNED_LABEL = 'Unassigned';

export function isUnassignedId(id: string | null | undefined): boolean {
  return !id || id.trim() === '';
}

export const UnassignedAvatar: React.FC<{
  size?: 'xs' | 'sm';
  srLabel?: boolean;
  className?: string;
}> = ({ size = 'xs', srLabel = true, className }) => {
  const dims = size === 'xs' ? 'h-5 w-5' : 'h-7 w-7';
  const icon = size === 'xs' ? 'h-3 w-3' : 'h-3.5 w-3.5';
  return (
    <span
      title={srLabel ? UNASSIGNED_LABEL : undefined}
      className={cn(
        dims,
        'inline-flex shrink-0 items-center justify-center rounded-full border border-dashed border-muted-foreground/45 bg-muted/40 text-muted-foreground select-none',
        className,
      )}
    >
      <User className={icon} aria-hidden="true" />
      {srLabel && <span className="sr-only">{UNASSIGNED_LABEL}</span>}
    </span>
  );
};

export const UnassignedChip: React.FC<{
  size?: 'xs' | 'sm';
  className?: string;
}> = ({ size = 'xs', className }) => (
  <span className={cn('inline-flex min-w-0 items-center gap-2 text-[13px] text-fg-3', className)}>
    <UnassignedAvatar size={size} srLabel={false} />
    <span className="truncate">{UNASSIGNED_LABEL}</span>
  </span>
);
