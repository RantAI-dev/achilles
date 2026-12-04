import React from 'react';
import { Menu } from '@base-ui/react/menu';
import { BellOff, Check, ChevronDown } from 'lucide-react';
import { cn } from '../../lib/cn';
import {
  buildDndUpdate,
  formatDndTriggerLabel,
  type DndChoice,
} from '../../lib/notifications/dnd';
import type { NotificationSettingsView } from './types';

export interface DndMenuProps {
  settings: NotificationSettingsView | null;
  onChange: (next: { isDndEnabled: boolean; dndEndsAt: string | null }) => void;
  now?: Date;
}

const MENU_CHOICES: ReadonlyArray<{ choice: DndChoice; label: string }> = [
  { choice: 'off', label: 'Off' },
  { choice: '1h', label: 'For 1 hour' },
  { choice: 'tomorrow_9am', label: 'Until tomorrow, 9:00' },
  { choice: 'indefinite', label: 'Until I turn it off' },
];

export const DndMenu: React.FC<DndMenuProps> = ({ settings, onChange, now }) => {
  const isDndActive = Boolean(settings?.isDndActive);
  const triggerLabel = formatDndTriggerLabel(settings, now ?? new Date());

  const handleSelect = (choice: DndChoice) => {
    onChange(buildDndUpdate(choice, now ?? new Date()));
  };

  return (
    <Menu.Root>
      <Menu.Trigger
        type="button"
        className={cn(
          'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium select-none cursor-pointer',
          'transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97]',
          'motion-reduce:transition-none motion-reduce:active:scale-100',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
          isDndActive
            ? 'border-border bg-secondary text-secondary-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent'
            : 'border-border bg-background text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground'
        )}
      >
        {isDndActive && <BellOff className="h-3 w-3 shrink-0" aria-hidden="true" />}
        <span className="truncate">{triggerLabel}</span>
        <ChevronDown className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
      </Menu.Trigger>

      <Menu.Portal>
        <Menu.Positioner side="bottom" align="end" sideOffset={6} className="z-50">
          <Menu.Popup
            className={cn(
              'w-48 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none',
              'origin-[var(--transform-origin)] transition-[transform,opacity] duration-[160ms] ease-[cubic-bezier(0.23,1,0.32,1)]',
              'data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96]',
              'data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:duration-[120ms]',
              'motion-reduce:transition-opacity motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100'
            )}
          >
            {MENU_CHOICES.map(({ choice, label }) => {
              const isSelected =
                (choice === 'off' && !isDndActive) ||
                (choice === 'indefinite' && isDndActive && settings?.dndEndsAt === null);

              return (
                <Menu.Item
                  key={choice}
                  onClick={() => handleSelect(choice)}
                  className="flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium text-foreground cursor-pointer outline-none select-none data-[highlighted]:bg-accent"
                >
                  <span>{label}</span>
                  {isSelected && (
                    <Check className="h-3.5 w-3.5 text-primary shrink-0" aria-hidden="true" />
                  )}
                </Menu.Item>
              );
            })}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
