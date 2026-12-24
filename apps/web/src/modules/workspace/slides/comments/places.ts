// Where a comment of a deck is: on a slide, or on one object of it, and what it is called there.
import type { Page, Paragraph, SlideElement } from '../deck';
import { bounds } from '../edit/geometry';
import { NEW_DRAFT } from '../../docs/comments/commentsStore';
import { isControl, MAX_QUOTE_CODE_POINTS } from '../../docs/comments/quote';
import { kindName } from '../stage/labels';
import { px } from '../stage/units';

export interface SlideAnchor {
  pageId: string;
  /** Null on the slide itself. */
  elementId: string | null;
  quotedText: string | null;
}

/** The objects a comment can be on: those of the slide itself, from back to front. */
export const ownOf = (page: Page) => page.elements.filter((element) => element.from === page.type);

const linesOf = (paragraphs: readonly Paragraph[]) =>
  paragraphs
    .map((paragraph) => paragraph.runs.map((run) => (run.type === 'text' ? run.text : run.type === 'break' ? '\n' : '')).join(''))
    .join('\n');

function textOf(element: SlideElement | undefined): string {
  if (!element) return '';
  if (element.kind === 'text' || element.kind === 'shape') return linesOf(element.text.paragraphs);
  if (element.kind !== 'table') return '';
  return element.cells.flatMap((cell) => cell.bodies.map((body) => linesOf(body.paragraphs))).join('\n');
}

/** A text as a thread keeps it; null when there is nothing to keep. */
export function quoted(text: string): string | null {
  const points = [...text].filter((char) => !isControl(char)).slice(0, MAX_QUOTE_CODE_POINTS);
  const kept = points.join('');
  return kept.trim() ? kept : null;
}

const titleOf = (page: Page) =>
  textOf(ownOf(page).find((element) => element.placeholder === 'title' || element.placeholder === 'centerTitle'));

/** A new comment goes on the box whose text is open, else on the one selected object, else on the slide. */
export function anchorFor(page: Page, selection: readonly string[], textBox: string | null): SlideAnchor {
  const elementId = textBox ?? (selection.length === 1 ? selection[0] : null);
  const element = ownOf(page).find((each) => each.id === elementId);
  return { pageId: page.id, elementId, quotedText: quoted(elementId === null ? titleOf(page) : textOf(element)) };
}

export function whereName(page: Page, elementId: string | null): string {
  if (elementId === null) return `Slide ${page.number}`;
  const element = ownOf(page).find((each) => each.id === elementId);
  return `${element ? kindName(element) : 'Object'} on slide ${page.number}`;
}

/** The draft of a new comment at this place. */
export const draftAt = ({ pageId, elementId }: Pick<SlideAnchor, 'pageId' | 'elementId'>) => `${NEW_DRAFT}:${pageId}/${elementId ?? ''}`;

/** Whether the slide, or the object on it, is gone; `page` is `null` for a slide that is. */
export const lostAt = (page: Page | null, elementId: string | null) =>
  !page || (elementId !== null && !ownOf(page).some((element) => element.id === elementId));

export const nameAt = (page: Page | null, elementId: string | null) => (page ? whereName(page, elementId) : 'Removed slide');

interface Anchored {
  anchor: { pageId: string; elementId?: string | null };
  createdAt: string;
}

export interface Placed<Thread> {
  thread: Thread;
  where: string;
  /** Why it has no place any more, or null when it has one. */
  gone: string | null;
}

/** The order of the deck: its slides, on a slide the slide first and then its objects from back to front, then age. */
export function inDeckOrder<Thread extends Anchored>(
  threads: readonly Thread[],
  slides: readonly { id: string }[],
  pageOf: (id: string) => Page | null,
): Placed<Thread>[] {
  const numbers = new Map(slides.map((slide, at) => [slide.id, at]));
  const ranked = threads.map((thread) => {
    const { pageId } = thread.anchor;
    const elementId = thread.anchor.elementId ?? null;
    const number = numbers.get(pageId);
    const page = number === undefined ? null : pageOf(pageId);
    if (!page) return { thread, where: 'Removed slide', gone: 'The slide was removed', slide: Infinity, depth: 0 };
    const depth = elementId === null ? -1 : ownOf(page).findIndex((element) => element.id === elementId);
    const lost = elementId !== null && depth < 0;
    return {
      thread,
      where: whereName(page, elementId),
      gone: lost ? 'The object was removed' : null,
      // What is gone comes after everything that has a place.
      slide: lost ? Number.MAX_SAFE_INTEGER : number!,
      depth,
    };
  });
  ranked.sort((a, b) => a.slide - b.slide || a.depth - b.depth || a.thread.createdAt.localeCompare(b.thread.createdAt));
  return ranked.map(({ thread, where, gone }) => ({ thread, where, gone }));
}

/** The width of the form, as its class sets it. */
const FORM_WIDTH = 320;

/** Under the object the comment is on, else in the corner of the slide. In the pixels of the page. */
export function placeOfComposer(page: Page, anchor: SlideAnchor, scale: number): { left: number; top: number } {
  const element = anchor.pageId === page.id ? ownOf(page).find((each) => each.id === anchor.elementId) : undefined;
  if (!element) return { left: 8, top: 8 };
  const [x, y, , h] = bounds(element.frame, element.rot);
  const widest = px(page.size[0]) * scale - FORM_WIDTH;
  return { left: Math.max(0, Math.min(px(x) * scale, widest)), top: px(y + h) * scale + 8 };
}

/** One mark: the open threads of a slide, or of one object on it. */
export interface Spot {
  pageId: string;
  elementId: string | null;
  /** The first of them in the panel. */
  threadId: string;
  count: number;
  where: string;
}

/** Threads whose place is gone have no mark. */
export function spotsOf<Thread extends Anchored & { id: string }>(
  threads: readonly Thread[],
  slides: readonly { id: string }[],
  pageOf: (id: string) => Page | null,
): Spot[] {
  const spots = new Map<string, Spot>();
  for (const { thread, where, gone } of inDeckOrder(threads, slides, pageOf)) {
    if (gone !== null) continue;
    const { pageId } = thread.anchor;
    const elementId = thread.anchor.elementId ?? null;
    const key = `${pageId}/${elementId ?? ''}`;
    const spot = spots.get(key) ?? { pageId, elementId, threadId: thread.id, count: 0, where };
    spots.set(key, { ...spot, count: spot.count + 1 });
  }
  return [...spots.values()];
}

export const commentCount = (count: number) => `${count} ${count === 1 ? 'comment' : 'comments'}`;

export interface SlideCount {
  count: number;
  threadId: string;
}

/** What the film strip shows: of each slide, how many and the first of them. */
export function countsOf(spots: readonly Spot[]): ReadonlyMap<string, SlideCount> {
  const counts = new Map<string, SlideCount>();
  for (const { pageId, count, threadId } of spots) {
    const held = counts.get(pageId);
    counts.set(pageId, held ? { ...held, count: held.count + count } : { count, threadId });
  }
  return counts;
}
