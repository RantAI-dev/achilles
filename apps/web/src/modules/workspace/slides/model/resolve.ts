// One element with every value final: what it takes from its counterparts (R4), its colours, its
// text and the defaults (R12).
import type { Fill, Link, Page, Picture, SlideElement, Stroke, TextBox } from '../deck';
import { resolveColor } from './color';
import { INSET, middleFrame } from './defaults';
import type { Mirror } from './mirror';
import type { RawElement } from './raw';
import type { FillValue, LevelStyle, LineValue, LinkValue } from './styleValues';
import { layoutTable } from './tables';
import { isBlank, makeRules, resolveParagraphs, type RawParagraph, type Theme } from './text';
import { family } from './tree';

/** What resolving reads beside the element, so that it can be told whether it still holds. */
export interface Lookups {
  images: Map<string, Picture | undefined>;
  slides: Map<string, boolean>;
}

export interface Scene {
  theme: Theme;
  size: readonly [number, number];
  mirror: Mirror;
  /** Whether a page is a live slide. */
  live(page: string): boolean;
  lookups: Lookups;
}

function picture(id: string | null, scene: Scene) {
  if (id === null) return null;
  const found = scene.mirror.images.get(id);
  scene.lookups.images.set(id, found);
  return found ?? null;
}

export function resolveFill(value: FillValue | null, scene: Scene): Fill {
  const color = (paint: Parameters<typeof resolveColor>[0]) => resolveColor(paint, scene.theme.palette);
  switch (value?.type) {
    case 'solid':
      return { type: 'solid', color: color(value.color) };
    case 'gradient':
      return { type: 'gradient', angle: value.angle, stops: value.stops.map(([place, paint]) => [place, color(paint)] as const) };
    case 'image':
      return { type: 'image', image: picture(value.image, scene), mode: value.mode ?? 'stretch', alpha: value.alpha ?? 100_000 };
    default:
      return { type: 'none' };
  }
}

function resolveStroke(value: LineValue | null, scene: Scene): Stroke {
  if (value?.type !== 'solid') return { type: 'none' };
  return { type: 'solid', color: resolveColor(value.color, scene.theme.palette), width: value.width, dash: value.dash ?? 'solid' };
}

/** A link to anything but a live slide does nothing (R9). */
function resolveLink(value: LinkValue | null, scene: Scene): Link | null {
  if (!value || 'href' in value) return value;
  const live = scene.live(value.page);
  scene.lookups.slides.set(value.page, live);
  return live ? value : null;
}

/** The level styles of a box and its counterparts, then the master's of its family (R5). */
export function levelsOf(element: RawElement, above: readonly RawElement[], theme: Theme): (readonly LevelStyle[] | null)[] {
  if (element.kind === 'table') return [theme.otherStyle];
  const kin = element.ph && family(element.ph[0]);
  const master = kin === 'title' ? theme.titleStyle : kin === 'body' ? theme.bodyStyle : theme.otherStyle;
  return [element.levels, ...above.map((other) => other.levels), master];
}

const paragraphsOf = (raw: readonly RawParagraph[], levels: (readonly LevelStyle[] | null)[], scene: Scene) =>
  resolveParagraphs(raw, makeRules(levels, scene.theme), scene.theme, (value) => resolveLink(value, scene));

export function resolveElement(
  element: RawElement,
  above: readonly RawElement[],
  from: Page['type'],
  grouped: boolean,
  scene: Scene,
): SlideElement {
  const chain = [element, ...above];
  // A key with those that go with it comes from the first that has it.
  const source = (key: 'frame' | 'geom') => chain.find((other) => other[key] !== null) ?? element;
  const inherited = <K extends 'fill' | 'stroke' | 'inset' | 'vAlign' | 'fit'>(key: K) =>
    (chain.find((other) => other[key] !== null)?.[key] ?? null) as RawElement[K];
  const placed = source('frame');
  const shaped = source('geom');
  const turns = element.kind !== 'table';
  const flip = turns ? placed.flip : null;
  const box = {
    id: element.id,
    from,
    frame: placed.frame ?? middleFrame(scene.size),
    rot: (turns ? placed.rot : null) ?? 0,
    flipH: flip === 'h' || flip === 'hv',
    flipV: flip === 'v' || flip === 'hv',
    group: grouped ? element.group : null,
    placeholder: element.ph?.[0] ?? null,
    name: element.name,
    alt: element.alt,
  };
  const geom = shaped.geom ?? (element.kind === 'line' ? 'straight' : 'rect');
  const stroke = () => resolveStroke(inherited('stroke'), scene);
  if (element.kind === 'line') {
    return { ...box, kind: 'line', geom, adjust: shaped.adjust, stroke: stroke(), ends: element.ends ?? ['none', 'none'] };
  }
  if (element.kind === 'image') {
    return {
      ...box, kind: 'image', image: picture(element.image, scene), geom, adjust: shaped.adjust,
      crop: element.crop ?? [0, 0, 0, 0], alpha: element.alpha ?? 100_000, stroke: stroke(), link: resolveLink(element.link, scene),
    };
  }
  const fill = resolveFill(inherited('fill'), scene);
  const levels = levelsOf(element, above, scene.theme);
  if (element.kind === 'table') {
    const table = layoutTable(element.rows, element.cols, element.cells);
    const lines = (list: typeof table.rows) => list.map(({ id, size }) => ({ id, size }));
    return {
      ...box, kind: 'table', fill, headerRow: element.headerRow, rows: lines(table.rows), cols: lines(table.cols),
      cells: table.cells.map(({ row, col, rowSpan, colSpan, fill: paint, vAlign, inset, borders, bodies }) => {
        const read = bodies.map((cell) => ({ key: cell.key as string | null, raw: scene.mirror.read(cell.body) }));
        const shown = read.filter((body, at) => at === 0 || !isBlank(body.raw));
        if (shown.length === 0) shown.push({ key: null, raw: scene.mirror.read(null) });
        return {
          row, col, rowSpan, colSpan,
          fill: resolveFill(paint, scene),
          vAlign: vAlign ?? 'top',
          inset: inset ?? INSET,
          borders: {
            top: resolveStroke(borders.top, scene), right: resolveStroke(borders.right, scene),
            bottom: resolveStroke(borders.bottom, scene), left: resolveStroke(borders.left, scene),
          },
          bodies: shown.map(({ key, raw }) => ({ key, paragraphs: paragraphsOf(raw, levels, scene) })),
        };
      }),
    };
  }
  const raw = scene.mirror.read(element.body);
  const text: TextBox = {
    paragraphs: paragraphsOf(raw, levels, scene),
    empty: isBlank(raw),
    inset: inherited('inset') ?? INSET,
    vAlign: inherited('vAlign') ?? 'top',
    fit: inherited('fit') ?? 'none',
  };
  return {
    ...box, kind: element.kind, geom: element.kind === 'text' ? 'rect' : geom, adjust: element.kind === 'text' ? null : shaped.adjust,
    fill, stroke: stroke(), link: resolveLink(element.link, scene), text,
  };
}
