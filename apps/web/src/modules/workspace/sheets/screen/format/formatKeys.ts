/** The keys of the toolbar, read before the grid reads them. */
import type { KeyboardEvent } from 'react';
import { toolbarFormats } from '../../calc/numberFormats';
import { filterKey } from '../../filter/toggle';
import { toggleStyle } from '../cellCommands';
import { ofComposition } from '../cellContent';
import type { Controller } from '../controller';
import { applyStyle, clearFormatting } from './formatCommands';
import { localCurrency } from './numberChoices';

type Act = (controller: Controller) => void;

const strike: Act = (c) => toggleStyle(c, 'strike');

const format =
  (code: (locale: string | undefined) => string): Act =>
  (c) =>
    applyStyle(c, { numFmt: code(c.workbook!.model.raw.locale) });

/** Ctrl+Shift and a digit, as in other spreadsheets. */
const NUMBERS: Record<string, Act> = {
  Digit1: format((locale) => toolbarFormats(locale).number),
  Digit2: format((locale) => toolbarFormats(locale).time),
  Digit3: format((locale) => toolbarFormats(locale).date),
  Digit4: format(localCurrency),
  Digit5: format((locale) => toolbarFormats(locale).percent),
  Digit6: format(() => '0.00E+00'),
};

/** By `code`, so that the keys are the same on every keyboard. */
function shortcut({ code, ctrlKey, metaKey, shiftKey, altKey }: KeyboardEvent): Act | undefined {
  const command = ctrlKey || metaKey;
  if (altKey) return shiftKey && !command && code === 'Digit5' ? strike : undefined;
  if (command && !shiftKey && code === 'Backslash') return clearFormatting;
  if (!command || !shiftKey) return undefined;
  if (code === 'KeyX') return strike;
  return ctrlKey && !metaKey ? NUMBERS[code] : undefined;
}

export function formatKeys(controller: Controller, event: KeyboardEvent): void {
  const root = event.currentTarget;
  const { target } = event;
  if (controller.readOnly) return;
  // A dialog or a menu is drawn elsewhere in the page, and a one line field has keys of its own.
  if (!(target instanceof Node) || !root.contains(target) || target instanceof HTMLInputElement || ofComposition(event)) return;
  const toBar = event.altKey && event.key === 'F10';
  const stop = toBar ? root.querySelector<HTMLElement>('[role="toolbar"] button[tabindex="0"]') : null;
  const act = stop ? () => stop.focus() : (shortcut(event) ?? filterKey(controller, event));
  if (!act) return;
  event.preventDefault();
  // The grid reads some of these as typing.
  event.stopPropagation();
  act(controller);
}
