/* The toolbar's part for an open text. */
import { useEffect, useReducer, useState } from 'react';
import {
  AlignCenter, AlignJustify, AlignLeft, AlignRight, Baseline, Bold, IndentDecrease, IndentIncrease, Italic, Link, List, ListOrdered,
  RemoveFormatting, Strikethrough, Underline, type LucideIcon,
} from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../../components/ui/popover';
import { linkAddress } from '../../docs/linkAddress';
import { shortcutText } from '../../docs/toolbarActions';
import { ToolbarButton, ToolbarTip } from '../../docs/ToolbarButton';
import type { TextRules } from '../model/deckModel';
import { SCHEME_NAMES } from '../model/styleValues';
import { cssColor } from '../stage/css';
import type { TextEditorHandle } from '../text/TextEditor';
import { Pick } from './Pick';
import type { Back } from './table/useBack';

const SIZES = [8, 9, 10, 11, 12, 14, 18, 20, 24, 28, 32, 36, 40, 44, 48, 54, 60, 72, 96];
const FONTS = ['Arial', 'Calibri', 'Cambria', 'Courier New', 'Georgia', 'Times New Roman', 'Verdana'];
const SPACINGS = [100_000, 115_000, 150_000, 200_000];
export const COLOR_NAMES = ['Dark 1', 'Light 1', 'Dark 2', 'Light 2', 'Accent 1', 'Accent 2', 'Accent 3', 'Accent 4', 'Accent 5', 'Accent 6', 'Link', 'Followed link'];
const TOGGLES = [
  ['bold', 'Bold', Bold, 'Mod+B'],
  ['italic', 'Italic', Italic, 'Mod+I'],
  ['underline', 'Underline', Underline, 'Mod+U'],
  ['strike', 'Strikethrough', Strikethrough, 'Mod+Shift+X'],
] as const;
const ALIGNS = [
  ['left', 'Align left', AlignLeft],
  ['center', 'Align centre', AlignCenter],
  ['right', 'Align right', AlignRight],
  ['justify', 'Justify', AlignJustify],
] as const;

function Press({ label, icon, keys, pressed, onClick }: { label: string; icon: LucideIcon; keys?: string; pressed?: boolean; onClick: () => void }) {
  return (
    <ToolbarTip label={label} shortcut={shortcutText(keys)}>
      <ToolbarButton label={label} icon={icon} aria-pressed={pressed} onClick={onClick} />
    </ToolbarTip>
  );
}

export function TextTools({ handle, rules }: { handle: TextEditorHandle; rules: TextRules }) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  useEffect(() => handle.subscribe(redraw), [handle]);
  const state = handle.state();
  if (!state) return null;
  const commands = () => handle.commands;
  const theme = (value: string) => rules.run({}, { font: { value } }).font;
  const fonts: (readonly [string, string])[] = [
    ['+major', `Headings (${theme('+major')})`],
    ['+minor', `Body (${theme('+minor')})`],
    ...FONTS.map((font) => [font, font] as const),
  ];

  return (
    <>
      {TOGGLES.map(([name, label, icon, keys]) => (
        <Press key={name} label={label} icon={icon} keys={keys} pressed={state[name] === true} onClick={() => commands()?.toggle(name)} />
      ))}
      <Pick
        label="Font size"
        shown={state.size === null ? '-' : String(state.size / 100)}
        value={String((state.size ?? 0) / 100)}
        options={SIZES.map((size) => [String(size), String(size)])}
        onPick={(size) => commands()?.setSize(Number(size) * 100)}
      />
      <Pick label="Font" shown={state.font ?? '-'} value={state.font ?? ''} options={fonts} onPick={(font) => commands()?.setFont(font)} />
      <Colors
        current={state.color && cssColor(state.color)}
        theme={SCHEME_NAMES.map((c, at) => ({ c, name: COLOR_NAMES[at], css: cssColor(rules.run({}, { color: { value: { c } } }).color) }))}
        onPick={(c) => commands()?.setColor({ c })}
      />
      <LinkTool current={state.link && 'href' in state.link ? state.link.href : null} linked={state.link !== null} handle={handle} />
      {ALIGNS.map(([align, label, icon]) => (
        <Press key={align} label={label} icon={icon} pressed={state.align === align} onClick={() => commands()?.setAlign(align)} />
      ))}
      <Pick
        label="Line spacing"
        shown={state.lineSpacing === null ? '-' : String(state.lineSpacing / 100_000)}
        value={String(state.lineSpacing)}
        options={SPACINGS.map((spacing) => [String(spacing), String(spacing / 100_000)])}
        onPick={(spacing) => commands()?.setLineSpacing(Number(spacing))}
      />
      <Press label="Bulleted list" icon={List} pressed={state.list === 'bullet'} onClick={() => commands()?.setList('bullet')} />
      <Press label="Numbered list" icon={ListOrdered} pressed={state.list === 'number'} onClick={() => commands()?.setList('number')} />
      <Press label="Decrease level" icon={IndentDecrease} onClick={() => commands()?.moveLevel(-1)} />
      <Press label="Increase level" icon={IndentIncrease} onClick={() => commands()?.moveLevel(1)} />
      <Press label="Clear formatting" icon={RemoveFormatting} onClick={() => commands()?.clearFormatting()} />
    </>
  );
}

interface ColorsProps {
  label?: string;
  icon?: LucideIcon;
  current: string | null;
  theme: readonly { c: string; name: string; css: string }[];
  onPick: (c: string) => void;
  /** Where the colour can also be none. */
  onNone?: () => void;
  /** For a tool: a pick closes the panel and the keys go back to what was worked on. */
  back?: Back;
}

export function Colors({ label = 'Text colour', icon = Baseline, current, theme, onPick, onNone, back }: ColorsProps) {
  const [open, setOpen] = useState(false);
  const picked = (pick: () => void) => {
    pick();
    if (!back) return;
    back.ran();
    setOpen(false);
  };
  return (
    <PopoverRoot
      open={open}
      onOpenChange={(next, details) => {
        setOpen(next);
        back?.onOpenChange(next, details);
      }}
    >
      <ToolbarTip label={label}>
        <PopoverTrigger render={<ToolbarButton label={label} icon={icon} style={{ boxShadow: current ? `inset 0 -3px 0 ${current}` : undefined }} />} />
      </ToolbarTip>
      <PopoverContent side="bottom" align="start" aria-label={label} finalFocus={back?.finalFocus}>
        <div className="flex w-40 flex-col gap-2">
          <div className="grid grid-cols-6 gap-1">
            {theme.map(({ c, name, css }) => (
              <button
                key={c}
                type="button"
                aria-label={name}
                title={name}
                className="size-5 rounded-sm border border-border focus-visible:ring-2 focus-visible:ring-ring"
                style={{ background: css }}
                onClick={() => picked(() => onPick(c))}
              />
            ))}
          </div>
          <label className="flex items-center justify-between gap-2 text-xs">
            Another colour
            <input
              type="color"
              defaultValue={current?.startsWith('#') ? current : undefined}
              // The browser's own `change` comes once, when a colour is settled on. React's `onChange`
              // comes all through a drag in the picker.
              ref={(node) => {
                const pick = () => picked(() => onPick(node!.value));
                node?.addEventListener('change', pick);
                return () => node?.removeEventListener('change', pick);
              }}
            />
          </label>
          {onNone && (
            <Button variant="ghost" size="sm" onClick={() => picked(onNone)}>
              No fill
            </Button>
          )}
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}

function LinkTool({ current, linked, handle }: { current: string | null; linked: boolean; handle: TextEditorHandle }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [refused, setRefused] = useState(false);
  const done = () => {
    setOpen(false);
    handle.focus();
  };
  return (
    <PopoverRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setTyped(current ?? '');
        setRefused(false);
      }}
    >
      <ToolbarTip label="Link">
        <PopoverTrigger render={<ToolbarButton label="Link" icon={Link} aria-pressed={linked} />} />
      </ToolbarTip>
      <PopoverContent side="bottom" align="start" aria-label="Link">
        <form
          noValidate
          className="flex w-64 flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const href = linkAddress(typed);
            if (!href) return setRefused(true);
            handle.commands?.setLink({ href });
            done();
          }}
        >
          <input
            type="text"
            inputMode="url"
            aria-label="Link address"
            aria-invalid={refused}
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
              setRefused(false);
            }}
            className="h-8 w-full rounded-md border border-border bg-background px-2 text-sm"
          />
          {refused && (
            <p role="alert" className="text-xs text-destructive">
              Enter a web address, an email address or a phone number.
            </p>
          )}
          <div className="flex justify-end gap-1">
            {linked && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  handle.commands?.removeLink();
                  done();
                }}
              >
                Remove
              </Button>
            )}
            <Button type="submit" size="sm">
              Save
            </Button>
          </div>
        </form>
      </PopoverContent>
    </PopoverRoot>
  );
}
