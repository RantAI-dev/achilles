// Ids of new rows, columns and sheets, and the client id a page writes with.
import type * as Y from 'yjs';
import { randomUuid } from '@/lib/randomUuid';

function randomPart(): string {
  const hex = randomUuid().replaceAll('-', '').slice(0, 12);
  const bytes = Array.from({ length: 6 }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_');
}

// Imports and the seed use at most 5 characters, so the two never meet.
const page = randomPart();
let made = 0;

/** 9 to 16 characters: the page's random part and a counter. */
export function newId(): string {
  made += 1;
  return `${page}${made.toString(36)}`;
}

/** Client id 1 is the seed's; the server refuses new blocks of it. */
export function avoidSeedClient(doc: Y.Doc): void {
  while (doc.clientID === 1) doc.clientID = Number.parseInt(randomUuid().slice(0, 8), 16);
}
