// Two editors of one document whose changes cross: nothing arrives until a test delivers it.
import type { Editor } from '@tiptap/core';
import * as Y from 'yjs';
import type { PmNode } from '../../../../../lib/docCodec';
import { ManualClock } from '../../../../../lib/docSync/__tests__/support/clock';
import { applyServerBytes } from '../../../../../lib/docSync/serverBytes';
import { SERVER_ORIGIN } from '../../../../../lib/docSync/types';
import { createDocEditor } from '../docEditor';

export interface Person {
  doc: Y.Doc;
  editor: Editor;
  clock: ManualClock;
  /** Own updates the other has not had yet. */
  out: Uint8Array[];
  /** The `textLost` reports, each as the text of its paragraphs. */
  lost: string[][];
}

export function pass({ clock }: Person, ms: number): void {
  clock.time += ms;
  while (clock.runDue());
}

/** Hands the oldest waiting update of `from` to `to`; false when nothing waits. */
export function deliver(from: Person, to: Person): boolean {
  const update = from.out.shift();
  return !!update && applyServerBytes(to.doc, [update]);
}

export function sync(a: Person, b: Person): void {
  while ([deliver(a, b), deliver(b, a)].some(Boolean));
}

export function pair(source: Y.Doc): [Person, Person] {
  const person = (id: number): Person => {
    const doc = new Y.Doc();
    // Fixed ids, so that a seed does the same thing every time.
    doc.clientID = id;
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), SERVER_ORIGIN);
    const out: Uint8Array[] = [];
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== SERVER_ORIGIN) out.push(update);
    });
    const clock = new ManualClock();
    const lost: string[][] = [];
    const editor = createDocEditor({
      doc,
      editable: true,
      clock,
      random: () => 0.5,
      onTextLost: (blocks: PmNode[]) => lost.push(blocks.map((block) => block.content?.[0].text ?? '')),
    });
    return { doc, editor, clock, out, lost };
  };
  return [person(1), person(2)];
}
