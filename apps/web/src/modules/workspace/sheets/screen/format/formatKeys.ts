/** The keys of the toolbar, read before the grid reads them. */
import type { KeyboardEvent } from 'react';
import { ofComposition } from '../cellContent';
import type { Controller } from '../controller';

export function formatKeys(controller: Controller, event: KeyboardEvent): void {
  const root = event.currentTarget;
  const { target } = event;
  if (controller.readOnly) return;
  // A dialog or a menu is drawn elsewhere in the page, and a one line field has keys of its own.
  if (!(target instanceof Node) || !root.contains(target) || target instanceof HTMLInputElement || ofComposition(event)) return;
  if (event.altKey && event.key === 'F10') {
    const stop = root.querySelector<HTMLElement>('[role="toolbar"] button[tabindex="0"]');
    if (!stop) return;
    event.preventDefault();
    event.stopPropagation();
    stop.focus();
  }
}
