import type { Editor } from '@tiptap/core';
import { ChevronDown } from 'lucide-react';
import React from 'react';
import { Button } from '../../../components/ui/button';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../../components/ui/menu';
import { cn } from '../../../lib/cn';
import { shortcutText, TEXT_ACTIONS } from './toolbarActions';
import { TOOLBAR_BUTTON, ToolbarTip } from './ToolbarButton';
import { useReturnToText } from './useReturnToText';

/** A heading of another level keeps its name here, but the menu does not offer it. */
function currentName(editor: Editor): string {
  if (editor.isActive('heading')) return `Heading ${editor.getAttributes('heading').level}`;
  if (editor.isActive('codeBlock')) return 'Code block';
  return 'Text';
}

export const BlockTypeMenu: React.FC<{ editor: Editor; editable: boolean }> = ({ editor, editable }) => {
  const menu = useReturnToText(editor, editable);
  const current = currentName(editor);
  const choose = (name: string) => {
    TEXT_ACTIONS.find((action) => action.label === name)?.run(editor);
    menu.setOpen(false);
  };
  return (
    <MenuRoot open={menu.open} onOpenChange={menu.onOpenChange} onOpenChangeComplete={menu.onOpenChangeComplete}>
      <ToolbarTip label="Block type">
        <MenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Block type: ${current}`}
              aria-disabled={!editable}
              className={cn(TOOLBAR_BUTTON, 'w-28 justify-between gap-1 px-2')}
            />
          }
        >
          <span className="truncate">{current}</span>
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-60" />
        </MenuTrigger>
      </ToolbarTip>
      <MenuContent side="bottom" align="start" aria-label="Block type">
        <MenuRadioGroup value={current} onValueChange={(value) => choose(value as string)}>
          {TEXT_ACTIONS.map(({ label, keys }) => (
            <MenuRadioItem key={label} value={label} closeOnClick>
              <span className="flex-1">{label}</span>
              <span className="text-xs text-muted-foreground">{shortcutText(keys)}</span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </MenuRoot>
  );
};
