import type { Watched } from '../metrics/watch.ts';
import type { BrowserKind } from '../types.ts';

export interface Person {
  name: string;
  number: number;
}

/** Three people who all send and watch each other. The first one is shaped. */
export const PEOPLE: readonly Person[] = [
  { name: 'ana', number: 1 },
  { name: 'ben', number: 2 },
  { name: 'cleo', number: 3 },
];
export const SHAPED = PEOPLE[0]!.name;

export const browsersFor = (kind: BrowserKind, people: readonly Person[]) =>
  people.map(({ name }) => ({ kind, people: [name] }));

/** Every camera and who watches it, those the shaped person watches first. */
export function watchedCameras(people: readonly Person[]): Watched[] {
  return people.flatMap((viewer) =>
    people
      .filter((from) => from !== viewer)
      .map((from) => ({ viewer: viewer.name, from: from.name, source: 'camera' as const })),
  );
}
