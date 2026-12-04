import React, { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Smile } from 'lucide-react';
import { QUICK_REACTIONS, REACTION_SET, type ReactionEmoji } from './reactionSet';

export interface ReactionPickerProps {
  onSelect: (emoji: ReactionEmoji) => void;
  selectedEmojis?: ReadonlySet<string>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: React.ReactElement;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
}

/**
 * Emoji picker popover anchored to the message hover toolbar. Offers QUICK_REACTIONS first,
 * followed by the full REACTION_SET grid; every item is keyboard-focusable.
 */
export const ReactionPicker: React.FC<ReactionPickerProps> = ({
  onSelect,
  selectedEmojis,
  open: controlledOpen,
  onOpenChange,
  trigger,
  side = 'top',
  align = 'start',
}) => {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;

  const setOpen = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const handlePick = (emoji: ReactionEmoji) => {
    onSelect(emoji);
    setOpen(false);
  };

  const defaultTrigger = (
    <button
      type="button"
      aria-label="React"
      className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <Smile className="h-3.5 w-3.5" />
    </button>
  );

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger render={trigger ?? defaultTrigger} />
      <Popover.Portal>
        <Popover.Positioner side={side} align={align} sideOffset={6} className="z-50">
          <Popover.Popup
            data-chat-popover="reaction-picker"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setOpen(false);
              }
            }}
            className="w-[264px] rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.95] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.95] motion-reduce:transition-none"
          >
            <div
              role="group"
              aria-label="Quick reactions"
              className="grid grid-cols-6 gap-1 pb-2 mb-2 border-b border-border"
            >
              {QUICK_REACTIONS.map((emoji) => {
                const selected = selectedEmojis?.has(emoji) ?? false;
                return (
                  <button
                    key={`quick-${emoji}`}
                    type="button"
                    aria-label={emoji}
                    aria-pressed={selected}
                    onClick={() => handlePick(emoji)}
                    className={`h-8 w-full inline-flex items-center justify-center rounded-md text-base leading-none select-none cursor-pointer transition-[transform,background-color] duration-125 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                      selected
                        ? 'bg-primary/15 ring-1 ring-primary/35'
                        : '[@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent'
                    }`}
                  >
                    {emoji}
                  </button>
                );
              })}
            </div>

            <div
              role="group"
              aria-label="All reactions"
              className="grid grid-cols-8 gap-0.5 max-h-44 overflow-y-auto"
            >
              {REACTION_SET.map((emoji) => {
                const selected = selectedEmojis?.has(emoji) ?? false;
                return (
                  <button
                    key={emoji}
                    type="button"
                    aria-label={emoji}
                    aria-pressed={selected}
                    onClick={() => handlePick(emoji)}
                    className={`h-7 w-7 inline-flex items-center justify-center rounded-md text-sm leading-none select-none cursor-pointer transition-[transform,background-color] duration-125 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                      selected
                        ? 'bg-primary/15 ring-1 ring-primary/35'
                        : '[@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent'
                    }`}
                  >
                    {emoji}
                  </button>
                );
              })}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};
