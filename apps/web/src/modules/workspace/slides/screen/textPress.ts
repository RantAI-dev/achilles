// What a press does to an open text: it stays for a press that belongs to it, also in its box or in
// the notes but beside the letters, where the caret then goes to the nearest place.
import type { Page, SlideElement } from '../deck';
import { pagePoint, toFrame } from '../edit/geometry';
import { px } from '../stage/units';

/** A menu or a panel over the screen belongs to the toolbar, its edge and scrollbar too. */
const PANELS = '[data-keeps-text], [role="menu"], [role="dialog"]';

function inFrame(box: SlideElement, page: Page, slide: Element, event: PointerEvent): boolean {
  const rect = slide.getBoundingClientRect();
  // 100 % where nothing is measured, as the slide is then drawn.
  const scale = rect.width / px(page.size[0]) || 1;
  const [x, y] = toFrame(pagePoint([event.clientX, event.clientY], rect, scale), box.frame, box.rot);
  return x >= 0 && x <= box.frame[2] && y >= 0 && y <= box.frame[3];
}

function caretNear(field: HTMLElement, clientX: number, clientY: number): void {
  const { left, top, right, bottom } = field.getBoundingClientRect();
  const x = Math.min(Math.max(clientX, left + 1), right - 1);
  const y = Math.min(Math.max(clientY, top + 1), bottom - 1);
  field.focus();
  const place = document.caretPositionFromPoint?.(x, y);
  const range = place ? null : document.caretRangeFromPoint?.(x, y);
  const node = place?.offsetNode ?? range?.startContainer;
  if (node && field.contains(node)) getSelection()?.collapse(node, place?.offset ?? range!.startOffset);
}

/** `box`: the element whose text is open, on `page`. */
export function textStays(event: PointerEvent, screen: Element, page: Page | null, box: SlideElement | null): boolean {
  const target = event.target as Element;
  if (target.closest?.(PANELS)) return true;
  const inText = !!target.closest?.('[data-text-layer]');
  const slide = screen.querySelector('[data-page]');
  const inBox = !!box && !!page && !!slide?.contains(target) && (inText || inFrame(box, page, slide, event));
  const pane = target.closest?.('[data-notes]');
  const notes = pane?.querySelector<HTMLElement>('[contenteditable="true"]');
  if (!inBox && !notes) return inText;
  // The scrollbar of the notes.
  if (pane === target && pane.clientWidth > 0 && event.offsetX >= pane.clientWidth) return true;
  const field = notes ?? slide!.querySelector<HTMLElement>('[data-text-layer] [contenteditable="true"]');
  if (field && !field.contains(target) && event.button === 0) {
    // Or the browser takes the focus from the text.
    event.preventDefault();
    caretNear(field, event.clientX, event.clientY);
  }
  return true;
}
