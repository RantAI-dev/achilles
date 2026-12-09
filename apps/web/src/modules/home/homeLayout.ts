/** Home is a grid of widgets the user arranges. This file is the pure model: which widgets exist,
 *  the sizes each one allows, the templates, and the edits (move, resize, add, remove). */

export type WidgetId =
  | 'composer'
  | 'inbox'
  | 'approvals'
  | 'upnext'
  | 'agenda'
  | 'minical'
  | 'due'
  | 'projects'
  | 'files'
  | 'agents';

/** s = a third of the row, m = half, l = two thirds, f = the full row. */
export type WidgetSize = 's' | 'm' | 'l' | 'f';

export interface PlacedWidget {
  id: WidgetId;
  size: WidgetSize;
  /** Where the user put it: the first of 12 columns, and the top in 4 px rows. A widget without a
   *  position is placed automatically (templates, and widgets just added). */
  x?: number;
  y?: number;
}

export interface WidgetSpec {
  name: string;
  /** The app the widget comes from; the gallery groups by it. */
  app: string;
  sizes: readonly WidgetSize[];
  defaultSize: WidgetSize;
}

export const WIDGETS: Record<WidgetId, WidgetSpec> = {
  composer: { name: 'Copilot', app: 'Copilot', sizes: ['l', 'f'], defaultSize: 'f' },
  inbox: { name: 'Inbox', app: 'Mail & Chat', sizes: ['m', 'l', 'f'], defaultSize: 'l' },
  approvals: { name: 'Approvals', app: 'Approvals', sizes: ['s', 'm'], defaultSize: 's' },
  upnext: { name: 'Up next', app: 'Calendar', sizes: ['s', 'm'], defaultSize: 's' },
  agenda: { name: 'This week', app: 'Calendar', sizes: ['m', 'l'], defaultSize: 'm' },
  minical: { name: 'Month', app: 'Calendar', sizes: ['s'], defaultSize: 's' },
  due: { name: 'Due soon', app: 'Tasks', sizes: ['s', 'm', 'l'], defaultSize: 's' },
  projects: { name: 'Projects', app: 'Tasks', sizes: ['s', 'm'], defaultSize: 'm' },
  files: { name: 'Recent files', app: 'Workspace', sizes: ['m', 'l', 'f'], defaultSize: 'f' },
  agents: { name: 'Agent activity', app: 'Agents', sizes: ['s', 'm'], defaultSize: 'm' },
};

export const WIDGET_IDS = Object.keys(WIDGETS) as WidgetId[];

/** Columns out of 12 that each size spans. */
export const SIZE_COLS: Record<WidgetSize, number> = { s: 4, m: 6, l: 8, f: 12 };
export const SIZE_LABEL: Record<WidgetSize, string> = { s: 'S', m: 'M', l: 'L', f: 'XL' };
export const SIZE_HINT: Record<WidgetSize, string> = {
  s: 'Small · a third of the row',
  m: 'Medium · half the row',
  l: 'Large · two thirds',
  f: 'Full row',
};

/** Rows (4 px each) left empty above the composer in the Focus template. */
const FOCUS_GAP = 32;

export type TemplateId = 'overview' | 'balanced' | 'focus';

const place = (items: [WidgetId, WidgetSize][]): PlacedWidget[] => items.map(([id, size]) => ({ id, size }));

export const TEMPLATES: Record<TemplateId, { name: string; widgets: PlacedWidget[] }> = {
  overview: {
    name: 'Overview',
    widgets: place([['files', 'f'], ['inbox', 'l'], ['upnext', 's'], ['due', 's'], ['composer', 'f']]),
  },
  balanced: {
    name: 'Balanced',
    widgets: place([['composer', 'f'], ['inbox', 'l'], ['upnext', 's'], ['due', 's'], ['files', 'f']]),
  },
  focus: {
    name: 'Focus',
    // The composer sits lower so the scene shows between it and the greeting.
    widgets: [{ id: 'composer', size: 'f', x: 0, y: FOCUS_GAP }, ...place([['approvals', 's'], ['upnext', 's'], ['due', 's']])],
  },
};

export const DEFAULT_LAYOUT: PlacedWidget[] = TEMPLATES.overview.widgets;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isWidgetId = (v: unknown): v is WidgetId => typeof v === 'string' && v in WIDGETS;

/** Reads a stored layout. Unknown widgets and repeats are dropped and a size the widget does not
 *  allow falls back to its default, so an old or edited value never breaks Home. */
export function parseLayout(raw: unknown): PlacedWidget[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<WidgetId>();
  const out: PlacedWidget[] = [];
  for (const item of raw) {
    const id = (item as { id?: unknown })?.id;
    if (!isWidgetId(id) || seen.has(id)) continue;
    seen.add(id);
    const { size, x, y } = item as { size?: unknown; x?: unknown; y?: unknown };
    const spec = WIDGETS[id];
    const w: PlacedWidget = { id, size: spec.sizes.includes(size as WidgetSize) ? (size as WidgetSize) : spec.defaultSize };
    if (isCount(x) && isCount(y)) {
      w.x = Math.min(x, 11);
      w.y = y;
    }
    out.push(w);
  }
  return out;
}

/** Moves the widget at `from` so it ends up at index `to`. */
export function moveWidget(list: PlacedWidget[], from: number, to: number): PlacedWidget[] {
  if (from === to || from < 0 || from >= list.length) return list;
  const next = list.slice();
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
  return next;
}

export function resizeWidget(list: PlacedWidget[], id: WidgetId, size: WidgetSize): PlacedWidget[] {
  if (!WIDGETS[id].sizes.includes(size)) return list;
  return list.map((w) => (w.id === id ? { ...w, size } : w));
}

export function removeWidget(list: PlacedWidget[], id: WidgetId): PlacedWidget[] {
  return list.filter((w) => w.id !== id);
}

/** Adds a widget at its default size, at the end. A widget is on Home at most once. */
export function addWidget(list: PlacedWidget[], id: WidgetId): PlacedWidget[] {
  if (list.some((w) => w.id === id)) return list;
  return [...list, { id, size: WIDGETS[id].defaultSize }];
}

/** Same widgets at the same sizes, in the same reading order; where each one sits is not compared. */
export function sameLayout(a: PlacedWidget[], b: PlacedWidget[]): boolean {
  const x = readingOrder(a);
  const y = readingOrder(b);
  return x.length === y.length && x.every((w, i) => w.id === y[i].id && w.size === y[i].size);
}

/** Widgets top to bottom, left to right; ones without a position keep their place after those. */
export function readingOrder(list: PlacedWidget[]): PlacedWidget[] {
  const placed = list.filter((w) => w.y !== undefined).sort((a, b) => a.y! - b.y! || a.x! - b.x!);
  return [...placed, ...list.filter((w) => w.y === undefined)];
}

/** Packs every widget back against the top and left, keeping their reading order. */
export function tidyLayout(list: PlacedWidget[]): PlacedWidget[] {
  return readingOrder(list).map(({ id, size }) => ({ id, size }));
}

/** Stores where each widget now sits. */
export function placeWidgets(list: PlacedWidget[], at: Map<WidgetId, { x: number; y: number }>): PlacedWidget[] {
  return list.map((w) => {
    const p = at.get(w.id);
    return p ? { ...w, x: p.x, y: p.y } : w;
  });
}

export function templateOf(list: PlacedWidget[]): TemplateId | null {
  return (Object.keys(TEMPLATES) as TemplateId[]).find((k) => sameLayout(TEMPLATES[k].widgets, list)) ?? null;
}
