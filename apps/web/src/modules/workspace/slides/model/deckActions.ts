// The actions on the deck as a whole: backgrounds, the theme of a master and the size of a page.
import type * as Y from 'yjs';
import type { NewPicture, Planned, View } from './actions';
import { imageOf } from './boxActions';
import * as rule from './keyValues';
import type { ColorScheme, Fonts } from './keyValues';
import { cleanName } from './slideActions';
import { fill, type FillValue } from './styleValues';
import { same } from './values';
import { change, setting, type Write } from './writer';

/** A whole theme. A name that is left out stays, and `null` takes it away. */
export interface Theme { name?: string | null; colors: ColorScheme; fonts: Fonts }

const pageMap = (view: View, id: string) => view.doc.getMap<Y.Map<unknown>>('pages').get(id);
const masterMap = (view: View, id: string) => (view.read.page(id)?.type === 'master' ? pageMap(view, id)! : null);

/** The write that sets a key, or deletes it for `null`; none when it is so already. */
function put(map: Y.Map<unknown>, key: string, value: unknown): Write[] {
  if (value === null) return map.has(key) ? [change(() => map.delete(key))] : [];
  return same(map.get(key), value) ? [] : [setting(() => map.set(key, structuredClone(value)), value)];
}

export function planSetBackground(view: View, ids: readonly string[], value: FillValue | null): Planned<undefined> {
  if (value !== null && !fill(value)) return null;
  const writes = [...new Set(ids)].flatMap((id) => (view.read.page(id) ? put(pageMap(view, id)!, 'bg', value) : []));
  return { result: undefined, writes };
}

/** The slide's own background as it is written, or none where it takes that of its layout. */
export function planCopyBackground(view: View, from: string, ids: readonly string[]): Planned<undefined> {
  if (!view.read.page(from)) return null;
  const value = pageMap(view, from)!.get('bg') ?? null;
  const writes = [...new Set(ids)].flatMap((id) => (id !== from && view.read.page(id) ? put(pageMap(view, id)!, 'bg', value) : []));
  return { result: undefined, writes };
}

export function planSetTheme(view: View, master: string, { name, colors, fonts }: Theme): Planned<undefined> {
  const map = masterMap(view, master);
  if (!map || !rule.colorScheme(colors) || !rule.fonts(fonts)) return null;
  const named = name === undefined ? [] : put(map, 'name', (name && cleanName(name)) || null);
  return { result: undefined, writes: [...named, ...put(map, 'colors', colors), ...put(map, 'fonts', fonts)] };
}

export function planSetBackgroundPicture(view: View, ids: readonly string[], picture: NewPicture): Planned<undefined> {
  const found = imageOf(view, picture);
  if (!found) return null;
  // Cut to the shape of the page and not stretched to it, so that a photo keeps its proportions.
  const planned = planSetBackground(view, ids, { type: 'image', image: found.image, mode: 'cover' });
  if (!planned || 'refused' in planned || planned.writes.length === 0) return planned;
  return { result: undefined, writes: [...found.first, ...planned.writes], adds: { images: found.first.length } };
}

/** Some entries of a theme value, which is one plain value: what is left out is taken from what is there. */
function planPart(view: View, master: string, key: 'colors' | 'fonts', part: object): Planned<undefined> {
  const map = masterMap(view, master);
  if (!map) return null;
  const read = key === 'colors' ? rule.colorScheme : rule.fonts;
  const value = { ...(read(map.get(key)) ?? {}), ...part };
  return read(value) ? { result: undefined, writes: put(map, key, value) } : null;
}

export const planSetThemeColors = (view: View, master: string, colors: Partial<ColorScheme>) => planPart(view, master, 'colors', colors);
export const planSetThemeFonts = (view: View, master: string, fonts: Partial<Fonts>) => planPart(view, master, 'fonts', fonts);

export function planSetSize(view: View, [w, h]: readonly [number, number]): Planned<undefined> {
  const size = rule.slideSize([Math.round(w), Math.round(h)]);
  if (!size || same(size, view.read.size)) return null;
  return { result: undefined, writes: put(view.doc.getMap('settings'), 'size', [...size]) };
}
