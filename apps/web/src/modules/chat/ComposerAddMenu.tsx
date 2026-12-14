import React from 'react';
import { Menu } from '@base-ui/react/menu';
import { BarChart3, Paperclip, Plus } from 'lucide-react';
import { Button, buttonVariants } from '../../components/ui/button';
import { cn } from '../../lib/cn';

interface ComposerAddMenuProps {
  /** Guests and thread replies have no poll, so the one action left is a plain attach button. */
  canPoll: boolean;
  attachDisabled: boolean;
  onAttach: () => void;
  onCreatePoll: () => void;
}

const ITEM_CLASS =
  'flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium cursor-pointer outline-none data-[highlighted]:bg-accent data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50';
const TRIGGER_CLASS = 'h-10 w-10 shrink-0 rounded-full bg-muted max-md:h-11 max-md:w-11';

/** What a message can carry besides text, behind one button at the start of the composer. */
export const ComposerAddMenu: React.FC<ComposerAddMenuProps> = ({
  canPoll,
  attachDisabled,
  onAttach,
  onCreatePoll,
}) => {
  if (!canPoll) {
    return (
      <Button
        variant="ghost"
        size="iconSm"
        aria-label="Add files"
        title="Add files"
        disabled={attachDisabled}
        onClick={onAttach}
        className={TRIGGER_CLASS}
      >
        <Paperclip className="h-4 w-4" />
      </Button>
    );
  }

  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label="Add to message"
        title="Add to message"
        className={cn(buttonVariants({ variant: 'ghost', size: 'iconSm' }), TRIGGER_CLASS)}
      >
        <Plus className="h-[18px] w-[18px]" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="top" sideOffset={10} align="start" className="z-50">
          <Menu.Popup className="w-48 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            <Menu.Item disabled={attachDisabled} onClick={onAttach} className={ITEM_CLASS}>
              <Paperclip className="h-4 w-4" />
              <span>Attach files</span>
            </Menu.Item>
            <Menu.Item onClick={onCreatePoll} className={ITEM_CLASS}>
              <BarChart3 className="h-4 w-4" />
              <span>Create poll</span>
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
