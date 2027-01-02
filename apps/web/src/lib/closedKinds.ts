// The kinds that can no longer be created, copied or brought back: a document, spreadsheet
// or presentation that already exists opens a card on a real server and its prototype screen
// in the demo. Every menu and demo handler asks this one function instead of keeping a list
// of its own.
const CLOSED_KINDS: ReadonlySet<string> = new Set(['doc', 'sheet', 'slide']);

/** Whether no new asset of this kind may come into being or return from Trash or a version. */
export function isClosedKind(kind: string): boolean {
  return CLOSED_KINDS.has(kind);
}
