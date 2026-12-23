import type { Editor } from '@tiptap/core';
import { ChevronDown } from 'lucide-react';
import React from 'react';
import { Button } from '../../../components/ui/button';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../../components/ui/menu';
import { cn } from '../../../lib/cn';
import { shortcutText } from './toolbarActions';
import { TOOLBAR_BUTTON, ToolbarTip } from './ToolbarButton';
import { useReturnToText } from './useReturnToText';

const LEVELS = [1, 2, 3] as const;

/** A heading of another level keeps its name here, but the menu does not offer it. */
function currentType(editor: Editor): { value: string; name: string } {
  if (editor.isActive('heading')) {
    const level = editor.getAttributes('heading').level as number;
    return { value: `heading-${level}`, name: `Heading ${level}` };
  }
  if (editor.isActive('codeBlock')) return { value: 'codeBlock', name: 'Code block' };
  return { value: 'text', name: 'Text' };
}

export const BlockTypeMenu: React.FC<{ editor: Editor; editable: boolean }> = ({ editor, editable }) => {
  const menu = useReturnToText(editor, editable);
  const current = currentType(editor);
  const choose = (value: string) => {
    const level = LEVELS.find((one) => value === `heading-${one}`);
    if (level) editor.commands.setHeading({ level });
    else editor.commands.setParagraph();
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
              aria-label={`Block type: ${current.name}`}
              aria-disabled={!editable}
              className={cn(TOOLBAR_BUTTON, 'w-28 justify-between gap-1 px-2')}
            />
          }
        >
          <span className="truncate">{current.name}</span>
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-60" />
        </MenuTrigger>
      </ToolbarTip>
      <MenuContent side="bottom" align="start" aria-label="Block type">
        <MenuRadioGroup value={current.value} onValueChange={(value) => choose(value as string)}>
          <MenuRadioItem value="text" closeOnClick>
            <span className="flex-1">Text</span>
            <span className="text-xs text-muted-foreground">{shortcutText('Mod+Alt+0')}</span>
          </MenuRadioItem>
          {LEVELS.map((level) => (
            <MenuRadioItem key={level} value={`heading-${level}`} closeOnClick>
              <span className="flex-1">{`Heading ${level}`}</span>
              <span className="text-xs text-muted-foreground">{shortcutText(`Mod+Alt+${level}`)}</span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </MenuRoot>
  );
};
