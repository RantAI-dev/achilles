import React, { useEffect, useRef } from 'react';
import { ArrowUpRight, Link2, Unlink } from 'lucide-react';
import { cn } from '../../../lib/cn';
import { focusLost } from '../../../lib/focusLost';
import type { WorkBacklinkRow } from './types';

interface WorkBacklinksProps {
  links: readonly WorkBacklinkRow[];
  onOpen: (itemId: string) => void;
  /** Resolves to a message when the unlink was refused. */
  onUnlink: (linkId: string) => void | Promise<string | null>;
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
  const sectionRef = useRef<HTMLElement | null>(null);
  const parentRef = useRef<HTMLElement | null>(null);
  const unlinkingRef = useRef<{ linkId: string; index: number } | null>(null);

  useEffect(() => {
    const unlinking = unlinkingRef.current;
    if (!unlinking || links.some((link) => link.linkId === unlinking.linkId)) return;
    unlinkingRef.current = null;
    if (!focusLost()) return;
    if (links.length > 0 && sectionRef.current) {
      const openButtons = Array.from(
        sectionRef.current.querySelectorAll<HTMLButtonElement>('[data-backlink-open]')
      );
      const target = openButtons[Math.min(unlinking.index, openButtons.length - 1)];
      if (target) {
        target.focus({ preventScroll: true });
        return;
      }
    }
    const parent = parentRef.current;
    if (!parent) return;
    const buttons = Array.from(parent.querySelectorAll<HTMLButtonElement>('button')).filter(
      (button) => !button.disabled && !button.closest('[aria-label="Linked work"]')
    );
    const preferred = buttons.find((button) => /link existing/i.test(button.textContent ?? ''));
    (preferred ?? buttons[0])?.focus({ preventScroll: true });
  }, [links]);

  const unlink = async (linkId: string, index: number) => {
    const unlinking = { linkId, index };
    unlinkingRef.current = unlinking;
    let refused = true;
    try {
      refused = typeof (await onUnlink(linkId)) === 'string';
    } finally {
      if (refused && unlinkingRef.current === unlinking) unlinkingRef.current = null;
    }
  };

  if (links.length === 0) {
    if (!emptyText) return null;
    return <p className={cn('text-[11px] text-muted-foreground', className)}>{emptyText}</p>;
  }
  return (
    <section
      ref={(el) => {
        sectionRef.current = el;
        if (el?.parentElement) parentRef.current = el.parentElement;
      }}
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
        {links.map(({ item, relation, linkId, canUnlink }, index) => {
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
                data-backlink-open=""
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
                  onClick={() => void unlink(linkId, index)}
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
