import React from 'react';
import { ArrowUpRight, Link2, Unlink } from 'lucide-react';
import { cn } from '../../../lib/cn';
import type { WorkBacklinkRow } from './types';

interface WorkBacklinksProps {
  links: readonly WorkBacklinkRow[];
  onOpen: (itemId: string) => void;
  onUnlink: (linkId: string) => void;
  variant?: 'chips' | 'list';
  className?: string;
  emptyText?: string;
}

export const WorkBacklinks: React.FC<WorkBacklinksProps> = ({
  links,
  onOpen,
  onUnlink,
  variant = 'chips',
  className,
  emptyText,
}) => {
  if (links.length === 0) {
    if (!emptyText) return null;
    return <p className={cn('text-[11px] text-muted-foreground', className)}>{emptyText}</p>;
  }
  return (
    <section
      aria-label="Linked work"
      className={cn(
        variant === 'list' ? 'flex flex-col gap-1' : 'flex flex-wrap items-center gap-1.5',
        className
      )}
    >
      {variant === 'list' && (
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
          <Link2 className="h-3 w-3 text-primary" aria-hidden="true" />
          Linked work
          <span className="tabular-nums text-muted-foreground">{links.length}</span>
        </span>
      )}
      <div className={variant === 'list' ? 'flex flex-col gap-1' : 'flex flex-wrap items-center gap-1.5'}>
        {links.map(({ item, relation, linkId, canUnlink }) => {
          const label = item.key ?? item.title;
          return (
            <span
              key={item.id}
              className={cn(
                'inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-background py-0.5 pl-1 pr-1 text-[11px]',
                variant === 'list' && 'w-fit'
              )}
            >
              <button
                type="button"
                onClick={() => onOpen(item.id)}
                aria-label={`Open ${label} in Work`}
                className="inline-flex min-h-7 max-w-[18rem] items-center gap-1.5 rounded-full px-2 text-left font-medium text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:min-h-11"
              >
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {relation === 'origin' ? 'Source' : 'Linked'}
                </span>
                <span className="truncate">{label}</span>
                <ArrowUpRight className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
              {canUnlink && linkId && (
                <button
                  type="button"
                  onClick={() => onUnlink(linkId)}
                  aria-label={`Unlink ${label}`}
                  title="Unlink reference (keeps the work item and the source)"
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-sm:h-11 max-sm:w-11"
                >
                  <Unlink className="h-3 w-3" aria-hidden="true" />
                </button>
              )}
            </span>
          );
        })}
      </div>
    </section>
  );
};
