import React, { useRef } from 'react';
import { Search, X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { Tooltip } from './tooltip';

export interface SearchInputProps {
  value: string;
  onChange: (val: string) => void;
  placeholder: string;
  size?: 'sm' | 'md';
  className?: string;
  inputClassName?: string;
  ariaLabel?: string;
  autoFocus?: boolean;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
}

export const SearchInput: React.FC<SearchInputProps> = ({
  value,
  onChange,
  placeholder,
  size = 'md',
  className,
  inputClassName,
  ariaLabel,
  autoFocus,
  onKeyDown,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div className={cn('relative', className)}>
      <Search
        className={cn(
          'text-muted-foreground absolute top-1/2 -translate-y-1/2 pointer-events-none',
          size === 'md' ? 'h-4 w-4 left-3' : 'h-3.5 w-3.5 left-2.5'
        )}
      />
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        autoFocus={autoFocus}
        placeholder={placeholder}
        aria-label={ariaLabel ?? placeholder}
        className={cn(
          'w-full rounded-md border border-input bg-background text-foreground placeholder:text-muted-foreground',
          'focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10',
          'transition-[border-color,box-shadow] duration-150',
          size === 'md' ? 'h-9 text-sm pl-9 pr-8' : 'h-8 text-xs pl-8 pr-7',
          inputClassName
        )}
      />
      {value.length > 0 && (
        <Tooltip content="Clear search">
          <button
            type="button"
            onClick={() => {
              onChange('');
              // The button leaves with the text it clears; the search goes on in the field.
              inputRef.current?.focus();
            }}
            aria-label="Clear search"
            data-keep-sheet
            className={cn(
              'absolute right-1.5 top-1/2 -translate-y-1/2 rounded flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer',
              'transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95]',
              size === 'md' ? 'h-6 w-6' : 'h-5 w-5'
            )}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      )}
    </div>
  );
};
