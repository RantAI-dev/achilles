import React from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../../../lib/cn';

// The round button of the stage control bar (calls and meetings share it). Dark stage styling on
// purpose: the stage stays zinc-950 in both themes, as in Google Meet, Zoom and Lark.

export interface ControlButtonClassOptions {
  active?: boolean;
  /** Red, for the off state of a mic or camera and for Leave. */
  danger?: boolean;
  /** `start` is the toggle half of a split button, `end` its narrow chevron half. */
  joined?: 'start' | 'end' | null;
  /** Shows the label beside the icon when the nearest `@container` (the bar) is 1152 px or wider. */
  label?: boolean;
  /** False sizes the button icon-only even with a label; undefined keeps the container rule. */
  showLabel?: boolean;
}

export function controlButtonClass({ active, danger, joined, label, showLabel }: ControlButtonClassOptions = {}): string {
  return cn(
    'inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-full text-sm font-medium select-none cursor-pointer',
    'bg-zinc-800 text-zinc-100 hover:bg-zinc-700',
    'transition-[transform,background-color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97]',
    'motion-reduce:transition-none motion-reduce:active:scale-100',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-zinc-950',
    'disabled:pointer-events-none disabled:opacity-50',
    label && showLabel !== false ? 'px-3.5' : 'w-10 px-0',
    active && 'bg-primary text-primary-foreground hover:bg-primary/90',
    danger && 'bg-destructive text-destructive-foreground hover:bg-destructive/90',
    joined === 'start' && 'rounded-l-full rounded-r-md',
    joined === 'end' && 'w-7 rounded-l-md rounded-r-full px-0'
  );
}

export type ControlButtonProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  icon: LucideIcon;
  /** Visible beside the icon at 640 px and wider; below that it is read by screen readers only. */
  label?: string;
  /** True shows the label at any width, false hides it at any width; omitted keeps the container rule. */
  labelVisible?: boolean;
  /** Required: the icon-only states must still have a name. */
  'aria-label': string;
  active?: boolean;
  danger?: boolean;
  joined?: 'start' | 'end' | null;
};

export const ControlButton = React.forwardRef<HTMLButtonElement, ControlButtonProps>(function ControlButton(
  { icon: Icon, label, labelVisible, active, danger, joined, className, type = 'button', ...rest },
  ref
) {
  // The bar chooses per tier: labelVisible true/false beats the container rule used elsewhere.
  const labelClass = labelVisible === false ? 'sr-only' : labelVisible === true ? undefined : 'sr-only @6xl:not-sr-only';
  return (
    <button
      ref={ref}
      type={type}
      className={cn(controlButtonClass({ active, danger, joined, label: Boolean(label), showLabel: labelVisible }), className)}
      {...rest}
    >
      <Icon aria-hidden="true" className="h-[18px] w-[18px] shrink-0" />
      {label ? <span className={labelClass}>{label}</span> : null}
    </button>
  );
});
