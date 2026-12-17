import React from 'react';
import { Select as BaseSelect } from '@base-ui/react/select';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from '../../lib/cn';
import { usePortalContainer } from './portalContainer';

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
}

export interface SelectProps<T extends string = string> {
  value: T;
  onValueChange: (value: T) => void;
  options: ReadonlyArray<SelectOption<T>>;
  placeholder?: string;
  size?: 'sm' | 'md';
  /** `property`: a borderless value in a property list (task details), with no chevron. */
  variant?: 'default' | 'cell' | 'property';
  hideChevron?: boolean;
  renderValue?: (selectedOption: SelectOption<T> | undefined, value: T) => React.ReactNode;
  renderOption?: (option: SelectOption<T>) => React.ReactNode;
  className?: string;
  popupClassName?: string;
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
  'aria-describedby'?: string;
}

export function Select<T extends string = string>({
  value,
  onValueChange,
  options,
  placeholder,
  size = 'md',
  variant = 'default',
  hideChevron = false,
  renderValue,
  renderOption,
  className,
  popupClassName,
  disabled,
  id,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
}: SelectProps<T>) {
  const container = usePortalContainer();
  return (
    <BaseSelect.Root
      items={options}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) {
          onValueChange(next as T);
        }
      }}
    >
      <BaseSelect.Trigger
        id={id}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        className={cn(
          variant === 'property'
            ? 'inline-flex max-w-full items-center gap-2 h-8 -mx-2 px-2 rounded-md bg-transparent text-[13px] text-foreground select-none cursor-pointer transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-hover data-[popup-open]:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50'
            : variant === 'cell'
            ? 'inline-flex items-center justify-between gap-1.5 w-full h-full px-2.5 bg-transparent text-foreground select-none cursor-pointer transition-[background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-muted/35 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50'
            : cn(
                'inline-flex items-center justify-between gap-2 rounded-md border border-border bg-background text-foreground select-none cursor-pointer transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50',
                size === 'sm' ? 'h-8 px-2.5 text-xs' : 'h-9 px-3 text-sm'
              ),
          className
        )}
      >
        <BaseSelect.Value className="truncate text-left flex-1 min-w-0">
          {(selectedValue) => {
            const matched = options.find((opt) => opt.value === selectedValue);
            if (renderValue) {
              return renderValue(matched, (selectedValue as T) ?? value);
            }
            return matched ? matched.label : placeholder ?? String(selectedValue ?? '');
          }}
        </BaseSelect.Value>
        {!hideChevron && variant !== 'property' && (
          <BaseSelect.Icon className="shrink-0 text-muted-foreground">
            <ChevronDown className={size === 'sm' || variant === 'cell' ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
          </BaseSelect.Icon>
        )}
      </BaseSelect.Trigger>

      <BaseSelect.Portal container={container ?? undefined}>
        <BaseSelect.Positioner sideOffset={6} alignItemWithTrigger={false} className="z-50">
          <BaseSelect.Popup
            className={cn(
              'min-w-[max(var(--anchor-width),10rem)] max-h-64 overflow-y-auto rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none',
              'origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
              'data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96]',
              'data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]',
              popupClassName
            )}
          >
            <BaseSelect.List className="space-y-0.5">
              {options.map((opt) => (
                <BaseSelect.Item
                  key={opt.value}
                  value={opt.value}
                  className="flex items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-sm text-foreground cursor-pointer outline-none select-none data-[highlighted]:bg-accent data-[selected]:font-medium"
                >
                  <BaseSelect.ItemText className="truncate flex-1 min-w-0">
                    {renderOption ? renderOption(opt) : opt.label}
                  </BaseSelect.ItemText>
                  <BaseSelect.ItemIndicator className="shrink-0 text-primary">
                    <Check className="h-3.5 w-3.5" />
                  </BaseSelect.ItemIndicator>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
