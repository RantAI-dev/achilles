// The places in the text that React draws: a node view or a decoration makes an empty element, and
// the part's overlay fills it, so those pieces have the app's context. One store for each editor.
import type { Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';

export type PortalContent =
  | { kind: 'image'; node: Node; selected: boolean; getPos: () => number | undefined }
  | { kind: 'upload'; id: string };

export interface Portal {
  key: number;
  dom: HTMLElement;
  content: PortalContent;
}

export interface PortalStore {
  add(dom: HTMLElement, content: PortalContent): number;
  set(key: number, content: PortalContent): void;
  remove(key: number): void;
  subscribe(run: () => void): () => void;
  snapshot(): readonly Portal[];
}

const stores = new WeakMap<Editor, PortalStore>();
// Across editors, so React never takes an element of a new one for one of the old.
let keys = 0;

function createStore(): PortalStore {
  let list: readonly Portal[] = [];
  const listeners = new Set<() => void>();
  const change = (next: readonly Portal[]) => {
    list = next;
    for (const run of listeners) run();
  };
  return {
    add(dom, content) {
      keys += 1;
      change([...list, { key: keys, dom, content }]);
      return keys;
    },
    set: (key, content) => change(list.map((portal) => (portal.key === key ? { ...portal, content } : portal))),
    remove: (key) => change(list.filter((portal) => portal.key !== key)),
    subscribe(run) {
      listeners.add(run);
      return () => listeners.delete(run);
    },
    snapshot: () => list,
  };
}

export function portalsOf(editor: Editor): PortalStore {
  let store = stores.get(editor);
  if (!store) {
    store = createStore();
    stores.set(editor, store);
  }
  return store;
}
