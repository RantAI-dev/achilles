/** Keys that work wherever the focus is in the editor. */
import type { KeyboardEvent } from 'react';
import type { Controller } from './controller';

/** Ctrl+PageUp and PageDown, taken before the grid reads them as moving a page. */
export function switchSheet(controller: Controller, event: KeyboardEvent): void {
  if (!event.ctrlKey || (event.key !== 'PageUp' && event.key !== 'PageDown')) return;
  const { tabs, sheetId } = controller;
  const next = tabs[tabs.findIndex((tab) => tab.id === sheetId) + (event.key === 'PageDown' ? 1 : -1)];
  event.preventDefault();
  event.stopPropagation();
  if (!next) return;
  controller.editing.commitAndMove('stay');
  controller.open(next.id);
}

/** Undo and redo outside the grid, which reads its own; a text field keeps the browser's. */
export function undoKeys(controller: Controller, event: KeyboardEvent): void {
  if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey) return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
  const key = event.key.toLowerCase();
  if (key !== 'z' && key !== 'y') return;
  event.preventDefault();
  if (key === 'y' || event.shiftKey) controller.redo();
  else controller.undo();
}
