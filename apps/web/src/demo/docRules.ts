// What the demo refuses in a top-level block an update touched, judged by the committed codec.
import type * as Y from 'yjs';
import type { DocCodec } from '../lib/docCodec';

/** The `validateDoc` kind, or another reason, that refuses one of `blocks`; null when all are taken. */
export function refusalIn(codec: DocCodec, blocks: (Y.XmlElement | Y.XmlText)[]): string | null {
  void codec;
  void blocks;
  throw new Error('not built');
}
