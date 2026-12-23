// Which page is above which (R2), the order of slides and layouts, and the counterparts of a
// placeholder (R4).
import type { PlaceholderRole } from '../deck';
import { inOrder, type RawElement, type RawPage } from './raw';

/** A page and those above it; a layout has no slide, a master neither. */
export interface Chain { slide: RawPage | null; layout: RawPage | null; master: RawPage | null }

export interface Tree {
  /** Live ones, in order. */
  slides: readonly RawPage[];
  numbers: ReadonlyMap<string, number>;
  /** Live ones, by master, in order. */
  layouts: readonly { page: RawPage; master: RawPage }[];
  chain(page: RawPage): Chain;
}

/** The first one that is not deleted, else the first. */
const first = (pages: readonly RawPage[]): RawPage | null => pages.find((page) => !page.deleted) ?? pages[0] ?? null;

export function buildTree(pages: ReadonlyMap<string, RawPage>): Tree {
  const of = (type: RawPage['type']) => [...pages.values()].filter((page) => page.type === type).sort(inOrder);
  const masters = of('master');
  const topMaster = first(masters);
  const above = (page: RawPage, type: RawPage['type']) => {
    const parent = page.parent === null ? undefined : pages.get(page.parent);
    return parent?.type === type && !parent.deleted ? parent : null;
  };
  const masterOf = (layout: RawPage) => above(layout, 'master') ?? topMaster;
  const layouts = of('layout');
  const topLayout = first(layouts.filter((layout) => masterOf(layout) === topMaster));
  const slides = of('slide').filter((slide) => !slide.deleted);
  // A page is read anew when it changes, so what was found here is looked up again by its id.
  const now = (page: RawPage | null) => (page ? (pages.get(page.id) ?? null) : null);
  return {
    slides,
    numbers: new Map(slides.map((slide, at) => [slide.id, at + 1])),
    layouts: masters.flatMap((master) =>
      layouts.filter((layout) => !layout.deleted && masterOf(layout) === master).map((page) => ({ page, master })),
    ),
    chain(page) {
      if (page.type === 'master') return { slide: null, layout: null, master: page };
      if (page.type === 'layout') return { slide: null, layout: page, master: now(masterOf(page)) };
      const layout = above(page, 'layout') ?? now(topLayout);
      return { slide: page, layout, master: now(layout ? masterOf(layout) : topMaster) };
    },
  };
}

export type Family = 'title' | 'body' | PlaceholderRole;

export function family(role: PlaceholderRole): Family {
  if (role === 'title' || role === 'centerTitle') return 'title';
  return role === 'body' || role === 'subtitle' || role === 'object' ? 'body' : role;
}

type Holder = RawElement & { ph: NonNullable<RawElement['ph']> };

/** The first of `holders`, which are in drawing order, that fits the first of `fits`; deleted ones last. */
function pick(holders: readonly Holder[], fits: ((ph: Holder['ph']) => boolean)[]): Holder | null {
  for (const deleted of [false, true]) {
    for (const fit of fits) {
      const found = holders.find((holder) => holder.deleted === deleted && fit(holder.ph));
      if (found) return found;
    }
  }
  return null;
}

/** The placeholders of the layout and the master that `element` takes from, the layout's first. */
export function counterparts(element: RawElement, layout: readonly RawElement[], master: readonly RawElement[]): RawElement[] {
  if (!element.ph) return [];
  const [role, index] = element.ph;
  const holders = (elements: readonly RawElement[]) => elements.filter((other): other is Holder => other.ph !== null);
  const near = pick(holders(layout), [
    (ph) => ph[1] === index && family(ph[0]) === family(role),
    (ph) => ph[0] === role,
    (ph) => family(ph[0]) === family(role),
  ]);
  const wanted = family(near?.ph[0] ?? role);
  const far = pick(holders(master), [(ph) => family(ph[0]) === wanted]);
  return [near, far].filter((found) => found !== null);
}
