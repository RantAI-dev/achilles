// Presses and keys on a table. They are read from the element around the slide before the overlay
// and the open text get them, and what is theirs goes past.
import { useRef, type KeyboardEvent, type MouseEvent, type PointerEvent, type TouchEvent } from 'react';
import type { TableBox, TableCell } from '../../deck';
import { composes } from '../../edit/keys';
import { beside } from './area';
import { drawnCell } from './drawn';
import { cellUnder } from './under';
import type { Choosing } from './useChoice';
import type { TableGround } from './useTables';

interface Actions extends Choosing {
  openCell: (of: TableBox, cell: TableCell, at?: Parameters<TableGround['openText']>[1]) => void;
  tabbed: (of: TableBox, cell: TableCell, step: 1 | -1) => { table: TableBox; cell: TableCell; before: string } | null;
  empty: () => void;
}

const STEPS: Record<string, readonly [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const FIELD = '[data-text-layer] [contenteditable="true"]';

export function tableGestures(ground: TableGround, tables: Actions) {
  const { page, editable, closeText, announce } = ground;
  const { table, rect, focus, typing, choose } = tables;
  /** The pointer that drags over cells, and their table. */
  const dragging = useRef<{ pointer: number; table: string } | null>(null);
  // The table went, or the right to change it.
  if (dragging.current && dragging.current.table !== table?.id) dragging.current = null;
  /** The next context menu was asked for by a key, for the cells that are chosen. */
  const keyed = useRef(false);

  const under = (event: MouseEvent) => (editable && page ? cellUnder(page, event.currentTarget, event) : null);
  const consume = (event: { preventDefault(): void; stopPropagation(): void }) => {
    event.preventDefault();
    event.stopPropagation();
  };
  /** A press says where the keys go next, also from the toolbar or the notes; the chosen cell takes them on. */
  const enter = (slide: Element) => slide.querySelector<HTMLElement>('[role="application"]')?.focus({ preventScroll: true });
  const holds = (cell: TableCell) => !!rect && cell.row >= rect.r1 && cell.row <= rect.r2 && cell.col >= rect.c1 && cell.col <= rect.c2;

  const onPointerDownCapture = (event: PointerEvent) => {
    if (event.button !== 0 || (event.target as Element).closest('[data-handle], [data-line]')) return;
    const found = under(event);
    // A table that is not chosen yet is chosen by the overlay.
    if (!found || found.table.id !== table?.id) return;
    // Another finger does not take a running drag over.
    if (dragging.current && dragging.current.pointer !== event.pointerId) return consume(event);
    // The border takes hold of the box, and leaves its cells.
    if (found.edge && !typing) return tables.clear();
    if (typing) {
      if (found.cell === typing && !event.shiftKey) return;
      consume(event);
      if (!event.shiftKey) return tables.openCell(found.table, found.cell, found.point);
      closeText();
    } else consume(event);
    enter(event.currentTarget);
    choose(found.table, found.cell, event.shiftKey);
    dragging.current = { pointer: event.pointerId, table: found.table.id };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMoveCapture = (event: PointerEvent) => {
    if (dragging.current?.pointer !== event.pointerId) return;
    const found = under(event);
    if (found && found.table.id === table?.id && found.cell !== focus) choose(found.table, found.cell, true);
  };

  const onPointerUpCapture = (event: PointerEvent) => {
    if (dragging.current?.pointer === event.pointerId) dragging.current = null;
  };

  // A release that never came; what a box under the page gives up is not the page's loss.
  const onLostPointerCapture = (event: PointerEvent) => {
    if (event.target === event.currentTarget) onPointerUpCapture(event);
  };

  const onDoubleClickCapture = (event: MouseEvent) => {
    // A line between two cells is neither of them.
    const found = (event.target as Element).closest('[data-line]') ? null : under(event);
    if (!found || found.table.id !== table?.id || found.cell === typing) return;
    event.stopPropagation();
    tables.openCell(found.table, found.cell, found.point);
  };

  const onContextMenuCapture = (event: MouseEvent) => {
    if (keyed.current) return void (keyed.current = false);
    const target = event.target as Element;
    const found = under(event);
    // Beside a table, and on words being typed, the browser has its own menu.
    if (!found || target.closest(FIELD)) return event.stopPropagation();
    if (found.table.id === table?.id && holds(found.cell)) return;
    if (typing) closeText();
    enter(event.currentTarget);
    choose(found.table, found.cell);
  };

  // The menu would else come to a finger held anywhere on the slide, also on words being typed.
  const onTouchStartCapture = (event: TouchEvent) => {
    const touch = event.touches[0];
    const found = editable && page && touch ? cellUnder(page, event.currentTarget, touch) : null;
    if (!found || found.table.id !== table?.id || typing) event.stopPropagation();
  };

  /** As a right press on the chosen cell would, so that the menu comes there. */
  const openMenu = (slide: Element) => {
    if (!table) return;
    const box = (focus && drawnCell(slide, table.id, focus.row, focus.col))?.getBoundingClientRect() ?? slide.getBoundingClientRect();
    keyed.current = true;
    slide.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 }));
  };

  const inText = (event: KeyboardEvent, of: TableBox, cell: TableCell) => {
    if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
    // In a cell the key is the table's, also in a list: the editor never indents with it.
    event.stopPropagation();
    const next = tables.tabbed(of, cell, event.shiftKey ? -1 : 1);
    // Before the first cell there is none, and the key leaves. In a full table it stays.
    if (next || !event.shiftKey) event.preventDefault();
    if (!next) return;
    tables.openCell(next.table, next.cell);
    announce(`${next.before}row ${next.cell.row + 1}, column ${next.cell.col + 1}`);
  };

  const onCell = (event: KeyboardEvent, of: TableBox, cell: TableCell) => {
    const { key } = event;
    const mod = event.ctrlKey || event.metaKey;
    // The text opens at once, and the browser composes into it.
    if (composes(event.nativeEvent)) return tables.openCell(of, cell);
    if (mod || event.altKey) return;
    if (STEPS[key]) {
      consume(event);
      const next = beside(of, cell, STEPS[key]);
      if (next) choose(of, next, event.shiftKey);
    } else if (key === 'Tab') {
      const next = tables.tabbed(of, cell, event.shiftKey ? -1 : 1);
      if (!next) return;
      consume(event);
      choose(next.table, next.cell, false, next.before);
    } else if (key === 'Enter' || key === 'F2') {
      consume(event);
      tables.openCell(of, cell);
    } else if (key === 'Escape') {
      consume(event);
      tables.clear();
      event.currentTarget.querySelector<HTMLElement>(`button[data-id="${CSS.escape(of.id)}"]`)?.focus({ preventScroll: true });
    } else if (key === 'Delete' || key === 'Backspace') {
      consume(event);
      tables.empty();
    } else if (key.length === 1) {
      // The text opens at once, and the key itself types into it.
      tables.openCell(of, cell);
    }
  };

  const onKeyDownCapture = (event: KeyboardEvent) => {
    // What the held pointer does from here on chooses nothing.
    if (event.key === 'Escape') dragging.current = null;
    if (!editable || event.defaultPrevented || !table) return;
    const target = event.target as HTMLElement;
    const cellFocused = !!target.closest('[data-cell-focus]');
    const writing = !!typing && !!target.closest('[data-text-layer]');
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      if (!cellFocused && !writing && target.dataset.id !== table.id) return;
      consume(event);
      return openMenu(event.currentTarget);
    }
    if (writing) inText(event, table, typing);
    else if (cellFocused && focus) onCell(event, table, focus);
  };

  /** Whether a press is for a table with open text, so that the text is not to be closed or walked. */
  const takes = (event: globalThis.PointerEvent, screen: Element) => {
    const slide = screen.querySelector('[data-page]');
    const target = event.target as Element;
    if (!editable || !page || !typing || !slide?.contains(target) || target.closest('[data-handle]')) return false;
    // Sizing a row or a column leaves the text where it is.
    if (target.closest('[data-line]')) return true;
    const found = cellUnder(page, slide, event);
    return !!found && found.table.id === table?.id && found.cell !== typing;
  };

  return {
    handlers: {
      onPointerDownCapture, onPointerMoveCapture, onPointerUpCapture, onPointerCancelCapture: onPointerUpCapture, onLostPointerCapture,
      onDoubleClickCapture, onContextMenuCapture, onKeyDownCapture, onTouchStartCapture,
    },
    takes,
  };
}
