// Which pages of the document a piece of work changed: an undone step shows its slide.
import type * as Y from 'yjs';

export function changedPages(doc: Y.Doc, work: () => void): Set<string> {
  const pages = doc.getMap('pages');
  const found = new Set<string>();
  const note = ({ changed }: Y.Transaction) => {
    for (const [type, keys] of changed) {
      if ((type as unknown) === pages) {
        for (const key of keys) if (key !== null) found.add(key);
        continue;
      }
      let item = (type as Y.AbstractType<unknown>)._item;
      while (item && (item.parent as unknown) !== pages) item = (item.parent as Y.AbstractType<unknown>)._item;
      if (item?.parentSub) found.add(item.parentSub);
    }
  };
  doc.on('afterTransaction', note);
  try {
    work();
  } finally {
    doc.off('afterTransaction', note);
  }
  return found;
}
