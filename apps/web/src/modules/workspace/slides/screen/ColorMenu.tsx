/* The one colour menu of the screen: theme colours with their steps, and a colour of one's own. */
import { useState, type ReactElement, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../../components/ui/popover';
import { cn } from '../../../../lib/cn';
import { ToolbarButton, ToolbarTip } from '../../docs/ToolbarButton';
import type { ColorValue } from '../model/styleValues';
import type { Back } from './table/useBack';

const MAIN = [
  ['dk1', 'Dark 1'], ['lt1', 'Light 1'], ['dk2', 'Dark 2'], ['lt2', 'Light 2'], ['accent1', 'Accent 1'],
  ['accent2', 'Accent 2'], ['accent3', 'Accent 3'], ['accent4', 'Accent 4'], ['accent5', 'Accent 5'], ['accent6', 'Accent 6'],
] as const;
const LINKS = [['hlink', 'Link'], ['folHlink', 'Followed link']] as const;
/** The lightness steps of a theme colour, as presentation files have them. */
const STEPS = [
  ['', {}],
  [', lighter 80%', { mod: 20_000, off: 80_000 }],
  [', lighter 60%', { mod: 40_000, off: 60_000 }],
  [', lighter 40%', { mod: 60_000, off: 40_000 }],
  [', darker 25%', { mod: 75_000 }],
  [', darker 50%', { mod: 50_000 }],
] as const;

export interface ColorChoice {
  name: string;
  pressed?: boolean;
  onPick: () => void;
}

export interface ColorMenuProps {
  label: string;
  icon: LucideIcon;
  /** The colour that is drawn now, as CSS; `null` for none. */
  current: string | null;
  /** The chosen boxes differ. */
  mixed?: boolean;
  /** A colour of the document as it is drawn here. */
  css: (value: ColorValue) => string;
  onPick: (value: ColorValue) => void;
  /** What can be chosen instead of a colour. */
  extra?: readonly ColorChoice[];
  /** What is there now and is no colour, above the choices. */
  note?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** For a tool: after a choice the keys go back to what was worked on, not to the button. */
  back?: Back;
}

export function ColorMenu({ label, icon, current, mixed, css, onPick, extra, note, open, onOpenChange, back }: ColorMenuProps): ReactElement {
  const [held, setHeld] = useState(false);
  const change = (next: boolean) => {
    setHeld(next);
    onOpenChange?.(next);
  };
  // Not after the browser's own picker, which may still be up.
  const chosen = () => {
    back?.ran();
    change(false);
  };
  const name = mixed ? `${label}: mixed` : label;
  const drawn = mixed ? null : current;
  const swatch = (value: ColorValue, title: string) => {
    const color = css(value);
    return (
      <button
        key={title}
        type="button"
        aria-label={title}
        aria-pressed={drawn === color}
        title={title}
        className={cn('size-5 rounded-sm border border-border focus-visible:ring-2 focus-visible:ring-ring', drawn === color && 'ring-2 ring-primary')}
        style={{ background: color }}
        onClick={() => {
          onPick(value);
          chosen();
        }}
      />
    );
  };
  return (
    <PopoverRoot
      open={open ?? held}
      onOpenChange={(next, details) => {
        change(next);
        back?.onOpenChange(next, details);
      }}
    >
      <ToolbarTip label={name}>
        <PopoverTrigger render={<ToolbarButton label={name} icon={icon} style={{ boxShadow: drawn ? `inset 0 -3px 0 ${drawn}` : undefined }} />} />
      </ToolbarTip>
      <PopoverContent side="bottom" align="start" aria-label={label} finalFocus={back?.finalFocus}>
        <div className="flex w-59 flex-col gap-2">
          {mixed && <p className="m-0 text-xs text-muted-foreground">Mixed</p>}
          {note}
          {extra?.map((choice) => (
            <button
              key={choice.name}
              type="button"
              aria-pressed={choice.pressed}
              className={cn('rounded-md border border-border px-2 py-1 text-left text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring', choice.pressed && 'bg-accent')}
              onClick={() => {
                choice.onPick();
                chosen();
              }}
            >
              {choice.name}
            </button>
          ))}
          <div className="grid grid-cols-10 gap-1">
            {STEPS.flatMap(([step, parts]) => MAIN.map(([c, of]) => swatch({ c, ...parts }, `${of}${step}`)))}
            {LINKS.map(([c, of]) => swatch({ c }, of))}
          </div>
          <label className="flex items-center justify-between gap-2 text-xs">
            Another colour
            <input
              type="color"
              defaultValue={drawn?.startsWith('#') ? drawn : undefined}
              // The browser's own `change` comes once, when a colour is settled on. React's `onChange`
              // comes all through a drag in the picker.
              ref={(node) => {
                const pick = () => onPick({ c: node!.value });
                node?.addEventListener('change', pick);
                return () => node?.removeEventListener('change', pick);
              }}
            />
          </label>
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}
