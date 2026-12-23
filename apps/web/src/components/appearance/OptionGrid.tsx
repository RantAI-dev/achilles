import React, { useRef } from 'react';
import { cn } from '../../lib/cn';

export interface GridOption {
  value: string;
  label: string;
  content: React.ReactNode;
}

const MOVES: Record<string, (index: number, columns: number, last: number) => number> = {
  ArrowRight: (i) => i + 1,
  ArrowLeft: (i) => i - 1,
  ArrowDown: (i, columns) => i + columns,
  ArrowUp: (i, columns) => i - columns,
  Home: () => 0,
  End: (_i, _columns, last) => last,
};

/** One choice from a grid. Tab reaches the grid once; the arrow keys move inside it and Enter picks. */
export const OptionGrid: React.FC<{
  label: string;
  options: readonly GridOption[];
  value: string | null;
  columns: number;
  onPick: (value: string) => void;
  optionClassName?: string;
}> = ({ label, options, value, columns, onPick, optionClassName }) => {
  const root = useRef<HTMLDivElement>(null);
  const entry = Math.max(0, options.findIndex((option) => option.value === value));

  const onKeyDown = (e: React.KeyboardEvent) => {
    const move = MOVES[e.key];
    const buttons = [...(root.current?.querySelectorAll('button') ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (!move || at < 0) return;
    e.preventDefault();
    buttons[move(at, columns, buttons.length - 1)]?.focus();
  };

  return (
    <div
      ref={root}
      role="group"
      aria-label={label}
      onKeyDown={onKeyDown}
      className="grid gap-0.5"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
    >
      {options.map((option, index) => (
        <button
          key={option.value}
          type="button"
          aria-label={option.label}
          aria-pressed={option.value === value}
          title={option.label}
          tabIndex={index === entry ? 0 : -1}
          onClick={() => onPick(option.value)}
          className={cn(
            'grid h-8 cursor-pointer place-items-center rounded-md text-fg-2 transition-colors duration-150 hover:bg-hover hover:text-foreground',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 max-md:h-10',
            option.value === value && 'bg-brand-soft text-brand-text',
            optionClassName
          )}
        >
          {option.content}
        </button>
      ))}
    </div>
  );
};
