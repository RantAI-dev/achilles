import React from 'react';
import { cn } from '../../lib/cn';
import { Tooltip } from './tooltip';

export interface SegmentedControlOption<T extends string = string> {
  value: T;
  label: string;
  icon?: React.ReactNode;
  count?: number;
  tooltip?: string;
}

export interface SegmentedControlProps<T extends string = string> {
  value: T;
  onValueChange: (v: T) => void;
  options: ReadonlyArray<SegmentedControlOption<T>>;
  size?: 'sm' | 'md';
  iconOnly?: boolean;
  fullWidth?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
}

export function SegmentedControl<T extends string = string>({
  value,
  onValueChange,
  options,
  size = 'md',
  iconOnly = false,
  fullWidth = false,
  disabled = false,
  ariaLabel,
  className,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      className={cn(
        'items-center rounded-md border border-border bg-muted/60 p-0.5',
        fullWidth ? 'flex w-full' : 'inline-flex shrink-0',
        size === 'md' ? 'h-9' : 'h-8',
        disabled && 'opacity-65 cursor-not-allowed',
        className
      )}
    >
      {options.map((opt) => {
        const isActive = opt.value === value;
        const tooltipText = opt.tooltip ?? (iconOnly ? opt.label : undefined);

        const button = (
          <button
            key={opt.value}
            type="button"
            disabled={disabled}
            aria-label={opt.label}
            aria-pressed={isActive}
            onClick={() => {
              if (!disabled) onValueChange(opt.value);
            }}
            className={cn(
              'h-full inline-flex items-center justify-center gap-1.5 rounded-[5px] font-medium whitespace-nowrap select-none',
              'transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
              disabled ? 'cursor-not-allowed' : 'cursor-pointer active:scale-[0.98]',
              size === 'md'
                ? 'px-2.5 text-sm'
                : fullWidth
                  ? 'px-1.5 text-xs'
                  : 'px-2.5 text-xs',
              fullWidth && 'flex-1 min-w-0',
              isActive
                ? 'bg-background text-foreground shadow-2xs'
                : disabled
                  ? 'text-muted-foreground'
                  : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {opt.icon && (
              <span
                className={cn(
                  'shrink-0 inline-flex items-center justify-center',
                  isActive ? 'text-primary' : ''
                )}
              >
                {opt.icon}
              </span>
            )}
            {!iconOnly && <span className="truncate">{opt.label}</span>}
            {opt.count !== undefined && (
              <span className="tabular-nums text-[11px] opacity-75">{opt.count}</span>
            )}
          </button>
        );

        if (tooltipText) {
          return (
            <Tooltip key={opt.value} content={tooltipText}>
              {button}
            </Tooltip>
          );
        }

        return button;
      })}
    </div>
  );
}
