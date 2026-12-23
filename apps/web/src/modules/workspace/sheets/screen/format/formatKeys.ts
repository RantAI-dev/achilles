/** The keys of the toolbar, read before the grid reads them. */
import type { KeyboardEvent } from 'react';
import { toggleStyle } from '../cellCommands';
import { ofComposition } from '../cellContent';
import type { Controller } from '../controller';

type Act = (controller: Controller) => void;

const strike: Act = (c) => toggleStyle(c, 'strike');

/** By `code`, so that the keys are the same on every keyboard. */
function shortcut({ code, ctrlKey, metaKey, shiftKey, altKey }: KeyboardEvent): Act | undefined {
  const command = ctrlKey || metaKey;
  if (altKey) return shiftKey && !command && code === 'Digit5' ? strike : undefined;
  return command && shiftKey && code === 'KeyX' ? strike : undefined;
}

export function formatKeys(controller: Controller, event: KeyboardEvent): void {
  const root = event.currentTarget;
  const { target } = event;
  if (controller.readOnly) return;
  // A dialog or a menu is drawn elsewhere in the page, and a one line field has keys of its own.
  if (!(target instanceof Node) || !root.contains(target) || target instanceof HTMLInputElement || ofComposition(event)) return;
  const toBar = event.altKey && event.key === 'F10';
  const stop = toBar ? root.querySelector<HTMLElement>('[role="toolbar"] button[tabindex="0"]') : null;
  const act = stop ? () => stop.focus() : shortcut(event);
  if (!act) return;
  event.preventDefault();
  // The grid reads some of these as typing.
  event.stopPropagation();
  act(controller);
}
