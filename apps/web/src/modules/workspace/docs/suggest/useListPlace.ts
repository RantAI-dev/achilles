// Where a list goes: under the caret, or above it when there is no room below, always inside the
// text's column and what can be seen of the window, which the on-screen keyboard makes smaller.
import type { Editor } from '@tiptap/core';
import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';

const GAP = 6;
const EDGE = 8;
const TALLEST = 320;

/** `box` is absolutely placed in the scrolling column of the text. */
export function placeList(box: HTMLElement | null, editor: Editor, pos: number): CSSProperties {
  const column = box?.parentElement;
  if (!box || !column || editor.isDestroyed) return {};
  const outer = column.getBoundingClientRect();
  let point = { left: outer.left, top: outer.top, bottom: outer.top };
  try {
    point = editor.view.coordsAtPos(Math.min(pos, editor.state.doc.content.size));
  } catch {
    // No layout to measure, so the top of the text.
  }
  const seen = window.visualViewport;
  const seenTop = seen?.offsetTop ?? 0;
  const top = Math.max(outer.top, seenTop);
  // A column with no height has no layout: the window alone then bounds the list.
  const bottom = Math.min(outer.height > 0 ? outer.bottom : Infinity, seenTop + (seen?.height ?? window.innerHeight));
  const below = bottom - point.bottom - GAP - EDGE;
  const above = point.top - top - GAP - EDGE;
  const wanted = Math.min(box.scrollHeight, TALLEST);
  const under = wanted <= below || below >= above;
  const height = Math.max(0, Math.min(wanted, under ? below : above));
  const widest = column.clientWidth - box.offsetWidth - EDGE;
  return {
    top: (under ? point.bottom + GAP : point.top - GAP - height) - outer.top + column.scrollTop,
    left: Math.max(EDGE, Math.min(point.left - outer.left, widest)),
    maxHeight: wanted > height ? height : TALLEST,
  };
}

/** Places the list again when what it holds, or what can be seen, changes. */
export function useListPlace(
  box: RefObject<HTMLElement | null>,
  editor: Editor,
  open: boolean,
  from: number | undefined,
  rows: number,
): CSSProperties {
  const [place, setPlace] = useState<CSSProperties>({});
  useLayoutEffect(() => {
    if (!open || from === undefined) return;
    const run = () => setPlace(placeList(box.current, editor, from));
    run();
    const seen = window.visualViewport;
    const column = box.current?.parentElement;
    window.addEventListener('resize', run);
    seen?.addEventListener('resize', run);
    seen?.addEventListener('scroll', run);
    column?.addEventListener('scroll', run);
    return () => {
      window.removeEventListener('resize', run);
      seen?.removeEventListener('resize', run);
      seen?.removeEventListener('scroll', run);
      column?.removeEventListener('scroll', run);
    };
  }, [box, editor, open, from, rows]);
  return place;
}
