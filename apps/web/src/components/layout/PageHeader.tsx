import React from 'react';
import { MoreHorizontal } from 'lucide-react';
import { cn } from '../../lib/cn';
import { MenuContent, MenuRoot, MenuTrigger } from '../ui/menu';
import { Tooltip } from '../ui/tooltip';

export interface PageHeaderProps {
  title: React.ReactNode;
  /** A count after the title, in muted tabular figures. */
  count?: number;
  /** Something before the title, such as a project's colour dot. */
  leading?: React.ReactNode;
  /** The right side, in order: search, icon buttons, view switch, ⋯, then the primary button. */
  children?: React.ReactNode;
  className?: string;
}

/**
 * The one header row of a list page (DESIGN.md: title left; search, view, ⋯ and New right; all
 * controls 32 px). 56 px tall with no rule under it: the table header draws the first line.
 */
export const PageHeader: React.FC<PageHeaderProps> = ({ title, count, leading, children, className }) => (
  <div className={cn('relative flex h-14 shrink-0 items-center gap-2 px-6', className)}>
    <div className="flex min-w-0 items-center gap-2">
      {leading}
      <h1 className="truncate text-lg font-semibold tracking-[-0.02em] text-foreground">{title}</h1>
      {count !== undefined && <span className="shrink-0 text-[13px] tabular-nums text-fg-3">{count.toLocaleString('en-US')}</span>}
    </div>
    <div className="min-w-2 flex-1" />
    <div className="flex shrink-0 items-center gap-1.5">{children}</div>
  </div>
);

/** The ⋯ button of a page header and its menu. */
export const PageMoreMenu: React.FC<{ children: React.ReactNode; label?: string; triggerClassName?: string }> = ({ children, label = 'More actions', triggerClassName }) => (
  <MenuRoot>
    <Tooltip content={label} side="bottom">
      <MenuTrigger
        aria-label={label}
        className={triggerClassName ?? 'grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground data-[popup-open]:bg-hover data-[popup-open]:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40'}
      >
        <MoreHorizontal className={triggerClassName ? 'h-5 w-5' : 'h-4 w-4'} />
      </MenuTrigger>
    </Tooltip>
    <MenuContent side="bottom" align="end" sideOffset={6}>
      {children}
    </MenuContent>
  </MenuRoot>
);
