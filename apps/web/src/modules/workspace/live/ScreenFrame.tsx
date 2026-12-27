// What frames the screen of a shared file: the bar with its status and options, and what is below.
import React, { useRef } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../../../components/ui/menu';

/** An entry of a screen's own, above the way back to the old screen. */
export interface ScreenEntry {
  label: string;
  disabled?: boolean;
  /** False when nothing was started: `onStayed` follows, as for a screen that stayed. */
  pick: () => boolean;
}

interface ScreenMenuProps {
  /** Turns the choice of the new screen off in this browser. */
  useOld: () => void;
  /** False keeps the screen: something on it could not be written. */
  mayLeave?: () => boolean;
  /** The menu has closed over a screen that stayed. */
  onStayed?: () => void;
  entry?: ScreenEntry;
}

const ScreenMenu: React.FC<ScreenMenuProps> = ({ useOld, mayLeave, onStayed, entry }) => {
  const stayed = useRef(false);
  return (
    <MenuRoot
      // Only now: a closing menu takes the focus back to its button.
      onOpenChangeComplete={(open) => {
        if (open || !stayed.current) return;
        stayed.current = false;
        onStayed?.();
      }}
    >
      <MenuTrigger
        render={
          <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0" aria-label="Editor options" />
        }
      >
        <MoreHorizontal className="h-4 w-4" />
      </MenuTrigger>
      <MenuContent side="bottom" align="end">
        {entry && (
          <>
            <MenuItem
              disabled={entry.disabled}
              onClick={() => {
                if (!entry.pick()) stayed.current = true;
              }}
            >
              {entry.label}
            </MenuItem>
            <MenuSeparator />
          </>
        )}
        <MenuItem
          onClick={() => {
            if (mayLeave?.() ?? true) useOld();
            else stayed.current = true;
          }}
        >
          Use the old screen
        </MenuItem>
      </MenuContent>
    </MenuRoot>
  );
};

interface ScreenFrameProps {
  kind: 'sheet' | 'slide';
  bar?: React.ReactNode;
  menu: ScreenMenuProps;
  children: React.ReactNode;
}

export const ScreenFrame: React.FC<ScreenFrameProps> = ({ kind, bar, menu, children }) => (
  <div className="flex min-h-0 flex-1 flex-col" {...{ [`data-${kind}-screen`]: '' }} data-phone-footer="">
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1">
      <div className="flex min-w-0 flex-1 items-center gap-2">{bar}</div>
      <ScreenMenu {...menu} />
    </div>
    {children}
  </div>
);
