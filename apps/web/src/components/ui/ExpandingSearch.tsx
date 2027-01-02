import React, { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { Tooltip } from './tooltip';

export interface ExpandingSearchProps {
  value: string;
  onChange: (value: string) => void;
  /** What is searched, for the placeholder and the label: "Search tasks". */
  label: string;
  className?: string;
}

const isTyping = (el: Element | null) =>
  !!el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el as HTMLElement).isContentEditable);

/**
 * A page search that is an icon until it is needed, so it never reads as a second global search
 * next to ⌘K. Click or "/" opens a 280 px field (on a
 * phone, one over the whole header row); Esc or leaving it empty closes it again.
 */
export const ExpandingSearch: React.FC<ExpandingSearchProps> = ({ value, onChange, label, className }) => {
  const [open, setOpen] = useState(value.length > 0);
  const input = useRef<HTMLInputElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  const expanded = open || value.length > 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || isTyping(document.activeElement)) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      setOpen(true);
      requestAnimationFrame(() => input.current?.focus());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // After Esc closes the field, the keyboard focus goes to the search button instead of the page.
  useEffect(() => {
    if (expanded || !refocus.current) return;
    refocus.current = false;
    wrap.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, [expanded]);

  const openField = () => {
    setOpen(true);
    requestAnimationFrame(() => input.current?.focus());
  };

  return (
    <div
      ref={wrap}
      className={cn(
        'relative h-8 shrink-0 overflow-hidden rounded-md transition-[width,background-color,box-shadow] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
        expanded ? 'w-[280px] max-w-[calc(100vw-9rem)] bg-background max-md:absolute max-md:inset-x-6 max-md:z-10 max-md:h-10 max-md:w-auto max-md:max-w-none shadow-[inset_0_0_0_1px_var(--border)] focus-within:shadow-[inset_0_0_0_1px_var(--ring)]' : 'w-8',
        className
      )}
    >
      {expanded ? (
        <>
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <input
            ref={input}
            type="search"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onBlur={() => value.length === 0 && setOpen(false)}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              e.stopPropagation();
              refocus.current = true;
              onChange('');
              setOpen(false);
            }}
            placeholder={label}
            aria-label={label}
            className="h-full w-full bg-transparent pl-8 pr-8 text-[13px] max-md:text-base text-foreground placeholder:text-muted-foreground focus:outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {value.length > 0 && (
            <button
              type="button"
              onClick={() => {
                onChange('');
                input.current?.focus();
              }}
              aria-label="Clear search"
              className="absolute right-1 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </>
      ) : (
        <Tooltip content={label} shortcut="/" side="bottom">
          <button
            type="button"
            onClick={openField}
            aria-label={label}
            className="grid h-8 w-8 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <Search className="h-4 w-4" />
          </button>
        </Tooltip>
      )}
    </div>
  );
};
