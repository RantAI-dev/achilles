import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, Search } from 'lucide-react';
import { Drawer } from 'vaul';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../components/ui/popover';
import { ignoreTapsAbove } from '../../../lib/ignoreTapsAbove';
import { useIsPhone } from '../../../lib/phone';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import { cn } from '../../../lib/cn';

export interface PickOption {
  value: string;
  label: string;
  /** An avatar, dot or icon before the label, in the list and on the trigger. */
  icon?: React.ReactNode;
}

export interface PropertyPickerProps {
  /** The property's name: with the value, the trigger's accessible name; also the search field's placeholder. */
  label: string;
  value: string;
  options: readonly PickOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  /** Shown when the value matches no option. */
  placeholder?: string;
  /** A search field above the list; on by default for lists longer than eight. */
  searchable?: boolean;
  className?: string;
}

/** The trigger looks like the value's text until it is pointed at, as in a property list. */
export const propertyTriggerClass =
  'inline-flex h-8 max-w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-[13px] text-foreground transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-hover data-[popup-open]:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-60 max-md:h-11';

/**
 * A property value that opens the app's own list: no browser dropdowns in work details.
 * Long lists get a search field; arrows move through the list and Enter picks.
 */
export const PropertyPicker: React.FC<PropertyPickerProps> = ({
  label,
  value,
  options,
  onChange,
  disabled = false,
  placeholder = 'None',
  searchable,
  className,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const isPhone = useIsPhone();
  // On a phone, browser Back closes the sheet instead of leaving the item under it.
  usePhoneBack(isPhone && open, () => setOpen(false));
  // However the sheet closes (a pick, Esc, a tap outside, Back), the focus goes back to its field,
  // as the popover does on a wide screen.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (isPhone && wasOpen.current && !open) requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
    wasOpen.current = open;
  }, [open, isPhone]);
  const withSearch = searchable ?? options.length > 8;
  const selected = options.find((option) => option.value === value);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? options.filter((option) => option.label.toLowerCase().includes(q)) : options;
  }, [options, query]);

  const openChange = (next: boolean) => {
    if (next) {
      setQuery('');
      setActive(Math.max(0, options.findIndex((option) => option.value === value)));
      // Without a search field, the list takes the focus so the arrows work straight away.
      if (!withSearch) requestAnimationFrame(() => listRef.current?.focus({ preventScroll: true }));
    }
    setOpen(next);
  };

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const pick = (next: string) => {
    setOpen(false);
    if (next !== value) onChange(next);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((index) => (shown.length ? (index + step + shown.length) % shown.length : 0));
    } else if (!withSearch && (event.key === 'Home' || event.key === 'End') && shown.length) {
      // In the search field these keys move the caret, so only the plain list takes them.
      event.preventDefault();
      setActive(event.key === 'Home' ? 0 : shown.length - 1);
    } else if (event.key === 'Enter' && shown[active]) {
      event.preventDefault();
      pick(shown[active].value);
    } else if (!withSearch && event.key.length === 1 && /\S/.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) {
      // As in a browser list: a letter jumps to the next option that starts with it.
      const letter = event.key.toLowerCase();
      const order = shown.map((_, i) => (active + 1 + i) % shown.length);
      const next = order.find((i) => shown[i].label.toLowerCase().startsWith(letter));
      if (next !== undefined) setActive(next);
    }
  };


  const triggerContent = (
    <>
      {selected?.icon && <span className="contents" aria-hidden="true">{selected.icon}</span>}
      <span className={cn('min-w-0 truncate', !selected && 'text-fg-3')}>{selected?.label ?? placeholder}</span>
    </>
  );
  const listBody = (
    <>
      {withSearch && (
        <label className="mb-1 flex h-8 items-center gap-2 border-b border-border px-2">
          <Search className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
          <input
            // On a phone the sheet opens without the keyboard; search is one tap away.
            autoFocus={!isPhone}
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder={`Search ${label.toLowerCase()}`}
            aria-label={`Search ${label.toLowerCase()}`}
            aria-controls={listId}
            aria-activedescendant={shown[active] ? `${listId}-${active}` : undefined}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground placeholder:text-fg-3 focus:outline-none max-md:text-base"
          />
        </label>
      )}
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label={label}
        tabIndex={withSearch ? undefined : -1}
        onKeyDown={withSearch ? undefined : onKeyDown}
        aria-activedescendant={!withSearch && shown[active] ? `${listId}-${active}` : undefined}
        className="max-h-64 overflow-y-auto outline-none"
      >
        {shown.map((option, index) => (
          <div
            key={option.value}
            id={`${listId}-${index}`}
            data-index={index}
            role="option"
            aria-selected={option.value === value}
            onPointerMove={() => setActive(index)}
            onClick={() => pick(option.value)}
            className={cn(
              'flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-[13px] text-foreground max-md:h-11',
              index === active && 'bg-hover',
            )}
          >
            {option.icon && <span className="contents" aria-hidden="true">{option.icon}</span>}
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
            {option.value === value && <Check className="h-3.5 w-3.5 shrink-0 text-fg-2" aria-hidden="true" />}
          </div>
        ))}
        {shown.length === 0 && <p className="px-2 py-2 text-[13px] text-fg-3">No matches</p>}
      </div>
    </>
  );
  const triggerProps = {
    disabled,
    role: 'combobox',
    'aria-label': `${label}: ${selected?.label ?? placeholder}`,
    'aria-haspopup': 'listbox' as const,
    'aria-expanded': open,
    'aria-controls': open ? listId : undefined,
    className: cn(propertyTriggerClass, className),
  };

  // A phone gets a sheet from the bottom, in reach of the thumb, not a popover under the value.
  if (isPhone) {
    return (
      <>
        <button ref={triggerRef} type="button" {...triggerProps} onClick={() => openChange(true)}>
          {triggerContent}
        </button>
        <Drawer.Root open={open} onOpenChange={openChange} direction="bottom" repositionInputs={false}>
          <Drawer.Portal>
            <Drawer.Overlay className="fixed inset-0 z-[60] bg-black/40" />
            <Drawer.Content
              onPointerDownOutside={ignoreTapsAbove}
              className="fixed inset-x-0 bottom-0 z-[60] flex max-h-[80dvh] flex-col rounded-t-[26px] bg-background px-2 pb-[max(12px,env(safe-area-inset-bottom))] text-foreground outline-none dark:bg-popover"
            >
              <Drawer.Handle className="mx-auto mt-2 h-[5px] w-9 shrink-0 rounded-full bg-border" />
              <Drawer.Title className="px-3 pb-2 pt-3 text-[17px] font-semibold">{label}</Drawer.Title>
              <Drawer.Description className="sr-only">Choose {label.toLowerCase()}</Drawer.Description>
              <div className="flex min-h-0 flex-col [&>[role=listbox]]:max-h-none [&>[role=listbox]]:min-h-0 [&>[role=listbox]]:flex-1">
                {listBody}
              </div>
            </Drawer.Content>
          </Drawer.Portal>
        </Drawer.Root>
      </>
    );
  }

  return (
    <PopoverRoot open={open} onOpenChange={openChange}>
      <PopoverTrigger {...triggerProps}>{triggerContent}</PopoverTrigger>
      <PopoverContent side="bottom" align="start" sideOffset={4} aria-label={label} className="w-64 p-1">
        {listBody}
      </PopoverContent>
    </PopoverRoot>
  );
};
