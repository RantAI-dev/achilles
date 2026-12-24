// The words of a text that went away which nothing else keeps for the person, so that the same words
// are offered once: by the recovery, by "Copy unsaved" of a session that does not send, or here.
import type * as Y from 'yjs';
import type { PmNode } from '../../../../lib/docCodec';
import { blocksToPm } from '../../../../lib/docSync/recovery';
import type { DocSession } from '../../../../lib/docSync/types';
import { blocksToText } from '../../docs/blocksToText';

const lines = (blocks: readonly PmNode[] | undefined) => blocksToText(blocks ?? []).split('\n');

/**
 * `body`: the same text in the document served now. `saved`: what that document shows is what the
 * server has. `null` when every line is kept somewhere.
 */
export function unheld(words: string, session: DocSession, body: Y.XmlFragment | null, saved: boolean): string | null {
  const { recovery, phase } = session.getSnapshot();
  const kept = new Set([
    ...lines(recovery?.blocks),
    // The phases whose notice has that button.
    ...(phase === 'paused' || phase === 'stopped' || phase === 'readOnly' ? lines(session.unsentCopy()?.blocks) : []),
    ...(body && saved ? lines(blocksToPm(body.toArray() as Y.XmlElement[])) : []),
  ]);
  return words.split('\n').filter((line) => line && !kept.has(line)).join('\n') || null;
}
