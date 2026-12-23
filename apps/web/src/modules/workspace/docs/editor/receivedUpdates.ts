// The bytes of the updates a document receives. Yjs gives no listener for them, and the `update` event
// writes them anew, naming everything that went with a parent as if the sender had deleted it. So
// they are taken where the decoder reads them; a test fails if Yjs stops reading them there.
import * as Y from 'yjs';

type Decoder = InstanceType<typeof Y.UpdateDecoderV1>;

/** The updates read since a watched document last began a transaction; null while none is watched. */
let reading: Set<Uint8Array> | null = null;
let watched = 0;

const prototype = Y.UpdateDecoderV1.prototype;
let original: Decoder['readDsClock'] | null = null;

function install(): void {
  if (original) return;
  const read = prototype.readDsClock;
  original = read;
  prototype.readDsClock = function (this: Decoder) {
    reading?.add(this.restDecoder.arr);
    return read.call(this);
  };
}

/**
 * Watches one document. `take` hands out the updates read in the transaction that is ending: only
 * those that delete something, which are the only ones anybody asks about.
 */
export function watchReceived(doc: Y.Doc): { take(): Uint8Array[]; stop(): void } {
  install();
  watched += 1;
  reading ??= new Set();
  const begin = () => reading?.clear();
  doc.on('beforeTransaction', begin);
  return {
    take() {
      const taken = [...(reading ?? [])];
      reading?.clear();
      return taken;
    },
    stop() {
      doc.off('beforeTransaction', begin);
      watched -= 1;
      if (watched === 0) reading = null;
    },
  };
}
