// A slide under another layout: what takes its place from it, what is added, and what goes.
import type * as Y from 'yjs';
import type { Planned, View } from './actions';
import { elementsOf, flipOf, frameOf, shownOn } from './boxActions';
import { Build, newId } from './build';
import { ordered } from './copy';
import { middleFrame } from './defaults';
import { readElement, sharedMap, type RawElement } from './raw';
import { roomAt } from './order';
import { placeholders } from './slideActions';
import { isBlank, readBody } from './text';
import { counterparts, family } from './tree';
import { same } from './values';
import { change, setting, type Write } from './writer';

/** Placeholders that stand on a slide for themselves: no layout gives or takes them. */
const APART = new Set(['date', 'footer', 'number']);
/** What a placeholder holds when a slide gets it. */
const AS_MADE = new Set(['kind', 'ph', 'pos', 'body', 'geom']);

const rawsOf = (page: Y.Map<unknown>): RawElement[] =>
  ordered(page.get('elements')).flatMap((element) => readElement(element.id, element.map, () => null) ?? []);

/** Nothing was written into it or done to it. */
function untouched(map: Y.Map<unknown>): boolean {
  if ([...map.keys()].some((key) => !AS_MADE.has(key)) || map.get('kind') === 'table') return false;
  const body = map.get('body') as Y.XmlFragment | undefined;
  return !body || isBlank(readBody(body));
}

/**
 * The placeholders of a slide that have one of the layout for themselves, by the steps of R4, and
 * which of the layout's are taken by that.
 */
function matched(own: readonly RawElement[], layout: readonly RawElement[]) {
  const near = own.map((element) => {
    const found = counterparts(element, layout, [])[0];
    return { element, found: found && !found.deleted ? found : null };
  });
  const exact = ({ element, found }: (typeof near)[number]) =>
    found?.ph![1] === element.ph![1] && family(found.ph![0]) === family(element.ph![0]);
  const kept = new Set<RawElement>();
  const taken = new Set<string>();
  for (const one of [...near.filter(exact), ...near.filter((other) => !exact(other))]) {
    if (!one.found || taken.has(one.found.id)) continue;
    taken.add(one.found.id);
    kept.add(one.element);
  }
  return { kept, taken };
}

export function planSetLayout(view: View, ids: readonly string[], layout: string): Planned<undefined> {
  const chosen = view.read.layouts().find((found) => found.id === layout);
  if (!chosen) return null;
  const pages = view.doc.getMap<Y.Map<unknown>>('pages');
  const layoutMap = pages.get(layout)!;
  const layoutRaws = rawsOf(layoutMap);
  const masterMap = sharedMap(pages.get(chosen.master));
  const masterRaws = masterMap ? rawsOf(masterMap) : [];

  const build = new Build();
  const writes: Write[] = [];
  const onPage = new Map<string, number>();
  let added = 0;
  for (const { id: slide } of view.read.slides().filter((found) => ids.includes(found.id))) {
    const map = pages.get(slide)!;
    const elements = elementsOf(view, slide);
    if (!elements) continue;
    const own = elements.live.flatMap((element) => {
      const raw = readElement(element.id, element.map, () => null);
      return raw?.ph && !APART.has(raw.ph[0]) ? [raw] : [];
    });
    const { kept, taken } = matched(own, layoutRaws);
    const shown = shownOn(view, slide);
    const later: Write[] = map.get('parent') === layout ? [] : [setting(() => map.set('parent', layout), layout)];
    let gone = 0;
    for (const raw of own) {
      if (kept.has(raw)) continue;
      const element = elements.map.get(raw.id) as Y.Map<unknown>;
      if (untouched(element)) {
        gone += 1;
        later.push(change(() => element.set('deleted', true)));
        continue;
      }
      // What a person wrote stays where they saw it.
      const seen = shown.get(raw.id);
      if (raw.frame || !seen) continue;
      const next = [raw, ...counterparts(raw, layoutRaws, masterRaws)].find((other) => other.frame)?.frame;
      const frame = frameOf(seen.frame);
      if (!frame || same(frame, next ?? middleFrame(view.read.size))) continue;
      const turn = { ...(seen.rot ? { rot: seen.rot } : {}), ...(flipOf(seen) ? { flip: flipOf(seen) } : {}) };
      const keys = Object.entries({ frame, ...turn });
      later.push(setting(() => keys.forEach(([key, value]) => element.set(key, value)), keys, keys.length));
    }

    const offered = placeholders(layoutMap, taken);
    if (offered.length > 0) {
      // Below what is on the slide, as on a new one.
      const room = roomAt(elements.all, 0, offered.length, view.random);
      if (!room) return null;
      writes.push(...room.shifts);
      offered.forEach(([, spec], at) => {
        const made = build.box(elements.map, newId(), { ...spec, values: { ...spec.values, pos: room.made[at], deleted: true } });
        later.push(change(() => made.delete('deleted')));
      });
      added += offered.length;
    }
    if (offered.length !== gone) onPage.set(slide, offered.length - gone);
    writes.push(...later);
  }
  return {
    result: undefined,
    writes: [...build.writes, ...writes],
    adds: { elements: added, onPage, blocks: build.blocks, bytes: build.bytes },
  };
}
