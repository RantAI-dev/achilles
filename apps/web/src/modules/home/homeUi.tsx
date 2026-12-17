import React from 'react';
import { ArrowRight, type LucideIcon } from 'lucide-react';
import { cn } from '../../lib/cn';

/** A Home section: a quiet icon + title heading over its content, with no box around it
 *  (Notion-style). Rows are rounded hover tiles whose text lines up with the heading. */
export const HomeCard: React.FC<{
  title: string;
  icon?: LucideIcon;
  label?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}> = ({ title, icon: Icon, label, action, children, className }) => (
  <section aria-label={label ?? title} className={cn('min-w-0', className)}>
    <div className="mb-1 flex h-8 items-center gap-1.5">
      {Icon && <Icon className="h-3.5 w-3.5 text-fg-3" />}
      <h2 className="text-[13px] font-medium text-fg-2">{title}</h2>
      <div className="flex-1" />
      {/* Marked so Home's edit mode can hide links and filters without moving the heading. */}
      {action && <div data-home-action className="flex items-center">{action}</div>}
    </div>
    {children}
  </section>
);

/** Quiet "All files →" style link in a card header. */
export const HomeLink: React.FC<{ onClick: () => void; children: React.ReactNode }> = ({ onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    className="group/link -mr-2 h-7 inline-flex items-center gap-1 rounded-md px-2 text-[13px] font-medium text-fg-2 outline-none transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-hover hover:text-foreground active:scale-[0.97] cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
  >
    {children}
    <ArrowRight className="h-3.5 w-3.5 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover/link:translate-x-0.5 motion-reduce:transition-none" />
  </button>
);

export const ROW_BASE =
  'relative -mx-2 flex items-center gap-3 rounded-[10px] px-2 transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-hover';

/** A quiet icon button that appears on row hover, for row actions like Summarize. */
export const HOVER_SPARKLE_BTN =
  'size-7 rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-accent hover:text-primary inline-flex items-center justify-center transition-[opacity,transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0';

export const HomeEmpty: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="pb-2 pt-1 text-[13px] text-fg-2">{children}</p>
);
