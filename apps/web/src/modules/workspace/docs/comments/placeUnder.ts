// Where a box over the text goes so that it sits under a position of the editor.
import type { Editor } from '@tiptap/core';
import type { CSSProperties } from 'react';

/** `box` is absolutely placed in the scrolling column of the text. */
export function placeUnder(box: HTMLElement | null, editor: Editor, pos: number | undefined): CSSProperties {
  const column = box?.parentElement;
  if (!box || !column || editor.isDestroyed) return {};
  const outer = column.getBoundingClientRect();
  let point = { left: outer.left, bottom: outer.top };
  try {
    if (pos !== undefined) point = editor.view.coordsAtPos(Math.min(pos, editor.state.doc.content.size));
  } catch {
    // No layout to measure, so the top of the text.
  }
  const widest = column.clientWidth - box.offsetWidth - 8;
  return {
    top: point.bottom - outer.top + column.scrollTop + 6,
    left: Math.max(8, Math.min(point.left - outer.left, widest)),
  };
}
