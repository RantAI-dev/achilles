// Lightweight React portal registry for custom TipTap node views and upload decorations.
// Each MarkdownEditor owns one store; React renders portals via `createPortal` so views inherit app context.
import type { Node as PmNode } from '@tiptap/pm/model';

export type EditorPortalContent =
  | { kind: 'image'; node: PmNode; selected: boolean }
  | { kind: 'mermaid'; source: string }
  | { kind: 'upload'; id: string };

export interface EditorPortal {
  key: number;
  dom: HTMLElement;
  content: EditorPortalContent;
}

export interface EditorPortalStore {
  add(dom: HTMLElement, content: EditorPortalContent): number;
  update(key: number, content: EditorPortalContent): void;
  remove(key: number): void;
  subscribe(listener: () => void): () => void;
  snapshot(): readonly EditorPortal[];
}

let nextKey = 0;

export function createEditorPortalStore(): EditorPortalStore {
  let entries: readonly EditorPortal[] = [];
  const listeners = new Set<() => void>();

  const notify = (next: readonly EditorPortal[]) => {
    entries = next;
    for (const listener of listeners) listener();
  };

  return {
    add(dom, content) {
      nextKey += 1;
      const key = nextKey;
      notify([...entries, { key, dom, content }]);
      return key;
    },
    update(key, content) {
      notify(entries.map((entry) => (entry.key === key ? { ...entry, content } : entry)));
    },
    remove(key) {
      notify(entries.filter((entry) => entry.key !== key));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => entries,
  };
}
