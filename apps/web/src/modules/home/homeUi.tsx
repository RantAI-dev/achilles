import React from 'react';
import { ArrowRight } from 'lucide-react';
import { cn } from '../../lib/cn';

export const HOME_RING = 'shadow-[0_0_0_1px_var(--panel-ring),var(--card-lift)]';

/** White panel with a subtle ring and a soft lift. Rows inside are rounded hover tiles inset
 *  from the edge, with no hairlines between them (Notion-style lists). */
export const HomeCard: React.FC<{
  title: string;
  label?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}> = ({ title, label, action, children, className }) => (
  <section aria-label={label ?? title} className={cn('min-w-0 rounded-2xl bg-card', HOME_RING, className)}>
    <div className="h-12 flex items-center gap-2 pl-4 pr-2.5">
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      <div className="flex-1" />
      {action}
    </div>
    {children}
  </section>
);

/** Quiet "All files →" style link in a card header. */
export const HomeLink: React.FC<{ onClick: () => void; children: React.ReactNode }> = ({ onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    className="group/link h-7 inline-flex items-center gap-1 rounded-md px-2 text-[13px] font-medium text-fg-2 outline-none transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-hover hover:text-foreground active:scale-[0.97] cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
  >
    {children}
    <ArrowRight className="h-3.5 w-3.5 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover/link:translate-x-0.5 motion-reduce:transition-none" />
  </button>
);

export const ROW_BASE =
  'relative mx-2 flex items-center gap-3 rounded-[10px] px-2 transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] last:mb-2 hover:bg-hover';

export const HomeEmpty: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="px-4 pb-4 pt-1 text-[13px] text-fg-2">{children}</p>
);
