/* The keyboard and the clipboard of the overlay, and what it tells a screen reader after keys. */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { SlideElement } from '../deck';
import { boxLabel } from '../stage/labels';
import { EMU_PER_PX } from '../stage/units';
import { changed } from './drag';
import { commandFor, type EditCommand } from './keys';
import { itemOf, move, rotate, type Placements } from './transform';

interface Input {
  own: readonly SlideElement[];
  selection: readonly string[];
  editable: boolean;
  editing?: string | null;
  mac?: boolean;
  onSelect: (ids: readonly string[]) => void;
  onEdit: (id: string, point: null) => void;
  onPlace: (places: Placements, options: { copy: boolean }) => void;
  onCommand: (command: EditCommand) => void;
  onCopy?: (event: ClipboardEvent) => void;
  onCut?: (event: ClipboardEvent) => void;
  onPaste?: (event: ClipboardEvent) => void;
}

/** How long the keys rest before the new place is said. */
const REST = 500;
/** Commands that need no selected box. */
const WHOLE_PAGE: readonly EditCommand[] = ['selectAll', 'undo', 'redo'];

/** Whether a box holds text of its own. */
export const written = (element: SlideElement) => element.kind !== 'line' && element.kind !== 'image';

export const boxButton = (root: HTMLElement | null, id: string) =>
  [...(root?.querySelectorAll<HTMLElement>('button[data-id]') ?? [])].find((button) => button.dataset.id === id);

export const groupIds = (own: readonly SlideElement[], element: SlideElement) =>
  element.group ? own.filter((other) => other.group === element.group).map((other) => other.id) : [element.id];

/** The box Tab reaches from `from`, and what it then selects: a group is one stop until one is in it. */
function nextBox(own: readonly SlideElement[], selection: readonly string[], from: string | undefined, step: 1 | -1) {
  const at = own.findIndex((element) => element.id === from);
  const current = at < 0 ? null : own[at];
  const inside = current?.group && selection.length === 1 && selection[0] === current.id ? current.group : null;
  for (let i = at < 0 ? (step > 0 ? 0 : own.length - 1) : at + step; i >= 0 && i < own.length; i += step) {
    const element = own[i];
    if (!inside && current?.group && element.group === current.group) continue;
    return { id: element.id, ids: inside && element.group === inside ? [element.id] : groupIds(own, element) };
  }
  return null;
}

/** The new place or turn, as it is said. */
function saying(chosen: readonly SlideElement[], places: Placements, turn: boolean): string {
  const name = chosen.length === 1 ? boxLabel(chosen[0]) : `${chosen.length} boxes`;
  const moved = chosen.flatMap((element) => places[element.id] ?? []);
  if (turn) return chosen.length === 1 ? `${name} turned to ${Math.round(moved[0].rot / 60_000)} degrees` : `${name} turned`;
  const [x, y] = [0, 1].map((axis) => Math.round(Math.min(...moved.map((place) => place.frame[axis])) / EMU_PER_PX));
  return `${name} moved to ${x}, ${y}`;
}

export function useKeys(input: Input, root: RefObject<HTMLDivElement | null>) {
  const { own, selection, editable, editing = null } = input;
  const [message, setMessage] = useState('');
  const rest = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef(input);
  useLayoutEffect(() => {
    latest.current = input;
  });

  // Read before the commit: a box that is about to go still has the focus now.
  const focused = root.current?.contains(document.activeElement) ? document.activeElement : null;
  useLayoutEffect(() => {
    if (editing !== null || !focused || focused.isConnected || document.activeElement !== document.body) return;
    // The keys would otherwise reach nothing until Tab found the page again.
    root.current?.focus({ preventScroll: true });
  });

  const edited = useRef(editing);
  useEffect(() => {
    const was = edited.current;
    edited.current = editing;
    if (was === null || editing !== null) return;
    // Back to the box, unless the edit ended because the focus went somewhere else.
    if (!document.activeElement || document.activeElement === document.body) boxButton(root.current, was)?.focus({ preventScroll: true });
  }, [editing, root]);

  useEffect(() => {
    const pass = (event: ClipboardEvent) => {
      const { editing: text, editable: may, onCopy, onCut, onPaste } = latest.current;
      if (text || !root.current?.contains(document.activeElement)) return;
      if (event.type === 'copy') onCopy?.(event);
      else if (may) (event.type === 'cut' ? onCut : onPaste)?.(event);
    };
    const types = ['copy', 'cut', 'paste'] as const;
    for (const type of types) document.addEventListener(type, pass);
    return () => {
      clearTimeout(rest.current);
      for (const type of types) document.removeEventListener(type, pass);
    };
  }, [root]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (editing !== null) return;
    const mac = input.mac ?? /Mac|iPhone|iPad/.test(navigator.platform);
    const action = commandFor(event.nativeEvent, mac);
    if (!action) return;
    const chosen = own.filter((element) => selection.includes(element.id));
    const focus = (event.target as HTMLElement).dataset.id;
    const take = () => {
      event.preventDefault();
      event.stopPropagation();
    };

    if (action.type === 'next') {
      const from = focus ?? chosen.at(action.step > 0 ? -1 : 0)?.id;
      const next = nextBox(own, selection, from, action.step);
      // Past the last box Tab leaves the page, as it would without this.
      if (!next) return;
      take();
      input.onSelect(next.ids);
      boxButton(root.current, next.id)?.focus();
    } else if (action.type === 'escape') {
      if (!chosen.length) return;
      take();
      const [first] = chosen;
      const group = groupIds(own, first);
      input.onSelect(chosen.length === 1 && group.length > 1 ? group : []);
    } else if (action.type === 'command') {
      const { command } = action;
      if ((!editable && command !== 'selectAll') || (!chosen.length && !WHOLE_PAGE.includes(command))) return;
      take();
      if (command === 'selectAll') input.onSelect(own.map((element) => element.id));
      input.onCommand(command);
    } else if (action.type === 'edit') {
      // A focused box that is not selected is selected by the click the key makes.
      if (!editable || chosen.length !== 1 || !written(chosen[0]) || (focus && focus !== chosen[0].id)) return;
      if (!action.typed) take();
      input.onEdit(chosen[0].id, null);
    } else {
      if (!editable || !chosen.length) return;
      take();
      const items = chosen.map(itemOf);
      const places = action.type === 'move' ? move(items, action.by).places : rotate(items, action.by);
      if (!changed(items, places)) return;
      input.onPlace(places, { copy: false });
      const text = saying(chosen, places, action.type === 'rotate');
      clearTimeout(rest.current);
      rest.current = setTimeout(() => setMessage(text), REST);
    }
  };

  return { onKeyDown, message };
}
