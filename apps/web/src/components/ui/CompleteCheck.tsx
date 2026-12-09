import React from 'react';
import { Check } from 'lucide-react';
import { cn } from '../../lib/cn';

export interface CompleteCheckProps {
  checked: boolean;
  /** What gets completed, for the accessible name: "Complete <label>". */
  label: string;
  onToggle: () => void;
  className?: string;
}

/** The round "mark complete" check used for tasks everywhere: an 18 px circle in a 24 px target. */
export const CompleteCheck: React.FC<CompleteCheckProps> = ({ checked, label, onToggle, className }) => (
  <button
    type="button"
    role="checkbox"
    aria-checked={checked}
    aria-label={`Complete ${label}`}
    onClick={(e) => {
      e.stopPropagation();
      onToggle();
    }}
    // 24 px target (WCAG 2.2 target size) around the 18 px circle.
    className={cn('group/chk grid h-6 w-6 shrink-0 place-items-center rounded-full outline-none cursor-pointer', className)}
  >
    <span
      className={cn(
        'grid h-[18px] w-[18px] place-items-center rounded-full transition-[background-color,box-shadow,transform,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-active/chk:scale-[0.88] group-focus-visible/chk:ring-2 group-focus-visible/chk:ring-ring motion-reduce:transition-none',
        checked
          ? 'bg-ok text-white shadow-none'
          : 'text-transparent shadow-[inset_0_0_0_1.5px_var(--input)] group-hover/chk:text-ok group-hover/chk:shadow-[inset_0_0_0_1.5px_var(--ok)]'
      )}
    >
      <Check className="h-3 w-3" strokeWidth={3} />
    </span>
  </button>
);
