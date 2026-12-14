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
  'flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium max-md:h-[46px] max-md:gap-3 max-md:rounded-[14px] max-md:px-3 max-md:text-base max-md:font-normal max-md:[&_svg]:size-5 cursor-pointer outline-none data-[highlighted]:bg-accent data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50';
const TRIGGER_CLASS =
  'h-10 w-10 shrink-0 rounded-full bg-muted max-md:h-[46px] max-md:w-[46px] max-md:bg-background/80 max-md:backdrop-blur-xl max-md:shadow-(--float-shadow-sm) [&_svg]:transition-transform [&_svg]:duration-200 motion-reduce:[&_svg]:transition-none max-md:[&_svg]:size-[22px] data-[popup-open]:[&_svg]:rotate-45';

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
          <Menu.Popup className="w-48 max-md:w-[220px] max-md:rounded-[20px] max-md:border-0 max-md:p-1.5 max-md:shadow-(--bar-shadow) rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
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
