/** The font and the size of the text. */
import { ChevronDown } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Button } from '../../../../../components/ui/button';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../../../../components/ui/menu';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../../../components/ui/popover';
import { cn } from '../../../../../lib/cn';
import { TOOLBAR_BUTTON, ToolbarTip } from '../../../docs/ToolbarButton';
import { MAX_FONT_SIZE, MIN_FONT_SIZE } from '../../model/limits';
import type { SheetStyle } from '../../model/types';
import type { Controller } from '../controller';
import { FIELD } from './ColorPicker';
import { applyStyle } from './formatCommands';
import { useToolbarPopup } from './useToolbarPopup';

/** Installed with every common system, so a chosen one looks the same to the others. */
const FONTS = ['Arial', 'Courier New', 'Georgia', 'Times New Roman', 'Trebuchet MS', 'Verdana'];
const SIZES = [6, 7, 8, 9, 10, 11, 12, 14, 18, 24, 36];
/** What the grid draws a cell without a size with. */
const DEFAULT_SIZE = 10;

interface ControlProps {
  controller: Controller;
  style: SheetStyle | undefined;
}

export function FontMenu({ controller, style }: ControlProps) {
  const popup = useToolbarPopup(controller);
  const name = style?.font ?? 'Default';
  return (
    <MenuRoot open={popup.open} onOpenChange={popup.onOpenChange} onOpenChangeComplete={popup.onOpenChangeComplete}>
      <ToolbarTip label="Font">
        <MenuTrigger
          render={<Button variant="ghost" size="sm" aria-label={`Font: ${name}`} className={cn(TOOLBAR_BUTTON, 'w-28 justify-between gap-1 px-2')} />}
        >
          <span className="truncate">{name}</span>
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-60" />
        </MenuTrigger>
      </ToolbarTip>
      <MenuContent side="bottom" align="start" aria-label="Font">
        <MenuRadioGroup value={style?.font ?? ''} onValueChange={(value) => applyStyle(controller, { font: (value as string) || null })}>
          <MenuRadioItem value="" closeOnClick>
            Default
          </MenuRadioItem>
          {FONTS.map((font) => (
            <MenuRadioItem key={font} value={font} closeOnClick>
              <span style={{ fontFamily: `"${font}"` }}>{font}</span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </MenuRoot>
  );
}

function SizeForm({ current, onPick }: { current: number; onPick(size: number): void }) {
  const [typed, setTyped] = useState(String(current));
  const [refused, setRefused] = useState(false);
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const size = Number(typed);
    if (size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE) onPick(size);
    else setRefused(true);
  };
  return (
    <div className="flex w-40 flex-col gap-2">
      <form onSubmit={apply} noValidate>
        <input
          aria-label="Font size"
          aria-invalid={refused}
          inputMode="decimal"
          autoComplete="off"
          className={FIELD}
          value={typed}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            setTyped(event.target.value);
            setRefused(false);
          }}
        />
      </form>
      {refused && (
        <p role="alert" className="text-xs text-destructive">
          Type a size from {MIN_FONT_SIZE} to {MAX_FONT_SIZE}
        </p>
      )}
      <div className="grid grid-cols-4 gap-1">
        {SIZES.map((size) => (
          <Button key={size} variant="ghost" size="sm" aria-pressed={size === current} className="px-0 aria-pressed:bg-accent" onClick={() => onPick(size)}>
            {size}
          </Button>
        ))}
      </div>
    </div>
  );
}

export function SizeControl({ controller, style }: ControlProps) {
  const popup = useToolbarPopup(controller);
  const current = style?.size ?? DEFAULT_SIZE;
  return (
    <PopoverRoot open={popup.open} onOpenChange={popup.onOpenChange} onOpenChangeComplete={popup.onOpenChangeComplete}>
      <ToolbarTip label="Font size">
        <PopoverTrigger render={<Button variant="ghost" size="sm" aria-label={`Font size: ${current}`} className={cn(TOOLBAR_BUTTON, 'w-10 px-1 tabular-nums')} />}>
          {current}
        </PopoverTrigger>
      </ToolbarTip>
      <PopoverContent side="bottom" align="start" aria-label="Font size">
        <SizeForm
          current={current}
          onPick={(size) => {
            applyStyle(controller, { size });
            popup.close();
          }}
        />
      </PopoverContent>
    </PopoverRoot>
  );
}
