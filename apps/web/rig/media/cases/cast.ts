import type { Watched } from '../metrics/watch.ts';
import { numberOf } from '../signal/people.ts';
import type { BrowserKind, PersonNo, Source } from '../types.ts';

export type Name = 'ana' | 'ben' | 'cleo' | 'dan' | 'eli' | 'fay' | 'gus' | 'hal' | 'ida';

export const NUMBERS: Record<Name, PersonNo> = { ana: 1, ben: 2, cleo: 3, dan: 4, eli: 5, fay: 6, gus: 7, hal: 8, ida: 9 };
/** Whose network can be cut. A browser of her own is what that needs. */
export const SHAPED: Name = 'ana';
/** Who shares a browser. Whether something arrives can be told from a shared one too, how well can not. */
const BROWSERS: readonly (readonly Name[])[] = [['ana'], ['ben', 'cleo'], ['dan', 'eli']];

/** The browsers that hold these people. Those of a shared browser come along. */
export const browsersFor = (kind: BrowserKind, people: ReadonlySet<Name>, browsers = BROWSERS) =>
  browsers.filter((names) => names.some((name) => people.has(name))).map((names) => ({ kind, people: [...names] }));

/** One track somebody should get, and the number it has to carry. */
export interface Expected extends Watched {
  number: PersonNo;
}

const CALL: readonly Source[] = ['camera', 'microphone'];

export const expected = (viewer: Name, from: Name, sources: readonly Source[] = CALL): Expected[] =>
  sources.map((source) => ({ viewer, from, source, number: numberOf(NUMBERS[from], source) }));

/** Everybody gets everybody else. */
export const eachOther = (people: readonly Name[], sources: readonly Source[] = CALL): Expected[] =>
  people.flatMap((viewer) => people.filter((from) => from !== viewer).flatMap((from) => expected(viewer, from, sources)));
