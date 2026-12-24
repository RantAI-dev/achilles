import React, { useRef } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../../../../components/ui/menu';
import { setSheetEditorOn } from '../../docs/liveEditor';
import type { CsvDownloadControl } from '../export/useCsvDownload';

interface SheetScreenMenuProps {
  /** False keeps the screen: something on it could not be written. */
  mayLeave?: () => boolean;
  /** The menu has closed over a screen that stayed. */
  onStayed?: () => void;
  /** Left out, the file cannot be downloaded here. */
  download?: CsvDownloadControl;
}

export const SheetScreenMenu: React.FC<SheetScreenMenuProps> = ({ mayLeave, onStayed, download }) => {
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
        {download && (
          <>
            <MenuItem
              disabled={download.busy}
              onClick={() => {
                if (!download.start()) stayed.current = true;
              }}
            >
              {download.busy ? 'Preparing the CSV file…' : 'Download this sheet as CSV'}
            </MenuItem>
            <MenuSeparator />
          </>
        )}
        <MenuItem
          onClick={() => {
            if (mayLeave?.() ?? true) setSheetEditorOn(false);
            else stayed.current = true;
          }}
        >
          Use the old screen
        </MenuItem>
      </MenuContent>
    </MenuRoot>
  );
};
