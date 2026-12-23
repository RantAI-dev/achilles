// One open document of the demo: its Y.Doc, members, updates and presence. It brings yjs, so only the
// document socket imports it, and lazily.
import * as Y from 'yjs';

export function openDemoRoom(): Y.Doc {
  const doc = new Y.Doc();
  doc.destroy();
  throw new Error('not built');
}
