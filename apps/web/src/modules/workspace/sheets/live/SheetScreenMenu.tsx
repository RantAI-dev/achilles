import React from 'react';
import { MoreHorizontal } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../../components/ui/menu';
import { setSheetEditorOn } from '../../docs/liveEditor';

export const SheetScreenMenu: React.FC = () => (
  <MenuRoot>
    <MenuTrigger
      render={
        <Button type="button" variant="ghost" size="icon" className="h-8 w-8 shrink-0" aria-label="Editor options" />
      }
    >
      <MoreHorizontal className="h-4 w-4" />
    </MenuTrigger>
    <MenuContent side="bottom" align="end">
      <MenuItem onClick={() => setSheetEditorOn(false)}>Use the old screen</MenuItem>
    </MenuContent>
  </MenuRoot>
);
