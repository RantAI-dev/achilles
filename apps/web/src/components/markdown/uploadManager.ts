// Image upload lifecycle and ProseMirror widget decorations for MarkdownEditor.
// Pending uploads live only in decorations (never in the document), so serialized Markdown
// never contains an unfinished upload.
import type { Editor } from '@tiptap/core';
import type { Node as PmNode, NodeType } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { randomUuid } from '../../lib/randomUuid';
import type { EditorPortalStore } from './editorPortals';
import type { MarkdownImages } from './types';
import { isAllowedImageFile, MAX_UPLOAD_FILES } from './urlPolicy';

export interface UploadEntry {
  id: string;
  name: string;
  progress: number;
  failed: boolean;
  error: string | null;
}

interface PendingPlace {
  id: string;
  pos: number;
}

interface PlaceChange {
  add?: PendingPlace[];
  move?: PendingPlace[];
  remove?: string[];
}

const pendingKey = new PluginKey<readonly PendingPlace[]>('markdownPendingUploads');

function changePlaces(tr: Transaction, change: PlaceChange): Transaction {
  return tr.setMeta(pendingKey, change);
}

function placeOf(state: EditorState, id: string): number | undefined {
  return pendingKey.getState(state)?.find((place) => place.id === id)?.pos;
}

/** Finds the nearest valid block insertion boundary for `type` around `pos` without splitting a paragraph. */
function blockBoundaryFor(doc: PmNode, pos: number, type: NodeType): number {
  const clamped = Math.max(0, Math.min(pos, doc.content.size));
  const $pos = doc.resolve(clamped);
  if (!$pos.parent.isTextblock && $pos.parent.canReplaceWith($pos.index(), $pos.index(), type)) {
    return clamped;
  }
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const container = $pos.node(depth - 1);
    const index = $pos.index(depth - 1);
    const atStart = depth === $pos.depth && $pos.parentOffset === 0;
    for (const candidate of atStart ? [index, index + 1] : [index + 1, index]) {
      if (container.canReplaceWith(candidate, candidate, type)) {
        return candidate === index ? $pos.before(depth) : $pos.after(depth);
      }
    }
  }
  return doc.content.size;
}

export function createPendingUploadsPlugin(portals: EditorPortalStore): Plugin {
  const portalKeys = new WeakMap<globalThis.Node, number>();

  const makeWidget = (id: string, at: number, order: number) =>
    Decoration.widget(
      at,
      () => {
        const dom = document.createElement('div');
        dom.dataset.uploadPlaceholder = id;
        portalKeys.set(dom, portals.add(dom, { kind: 'upload', id }));
        return dom;
      },
      {
        key: `md-upload-${id}`,
        side: order + 1,
        ignoreSelection: true,
        stopEvent: () => true,
        destroy: (dom) => {
          const key = portalKeys.get(dom);
          if (key !== undefined) portals.remove(key);
        },
      },
    );

  return new Plugin<readonly PendingPlace[]>({
    key: pendingKey,
    state: {
      init: () => [],
      apply(tr, places) {
        let next = places;
        if (tr.docChanged && next.length > 0) {
          next = next.map((place) => ({ ...place, pos: tr.mapping.map(place.pos) }));
        }
        const change = tr.getMeta(pendingKey) as PlaceChange | undefined;
        if (!change) return next;
        const moved = new Map(change.move?.map((item) => [item.id, item.pos]));
        const kept = next
          .filter((place) => !change.remove?.includes(place.id))
          .map((place) => (moved.has(place.id) ? { ...place, pos: moved.get(place.id)! } : place));
        return [...kept, ...(change.add ?? [])];
      },
    },
    props: {
      decorations(state) {
        const places = pendingKey.getState(state) ?? [];
        if (places.length === 0) return null;
        const imageType = state.schema.nodes.image;
        return DecorationSet.create(
          state.doc,
          places.map((place, order) => makeWidget(place.id, blockBoundaryFor(state.doc, place.pos, imageType), order)),
        );
      },
    },
  });
}

interface InternalItem {
  entry: UploadEntry;
  file: File;
  abort: AbortController;
  generation: number;
}

export interface UploadManagerDeps {
  getEditor: () => Editor | null;
  getImages: () => MarkdownImages | undefined;
  onNotice: (message: string) => void;
  onBusyChange: (busy: boolean) => void;
}

export class MarkdownUploadManager {
  private items = new Map<string, InternalItem>();
  private list: readonly UploadEntry[] = [];
  private listeners = new Set<() => void>();
  private wasBusy = false;
  private generation = 0;

  constructor(private readonly deps: UploadManagerDeps) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = (): readonly UploadEntry[] => this.list;

  private emit(): void {
    this.list = [...this.items.values()].map((item) => ({ ...item.entry }));
    for (const listener of this.listeners) listener();
    const busy = [...this.items.values()].some((item) => !item.entry.failed);
    if (busy !== this.wasBusy) {
      this.wasBusy = busy;
      this.deps.onBusyChange(busy);
    }
  }

  add(files: Iterable<File>, pos?: number): void {
    const editor = this.deps.getEditor();
    const images = this.deps.getImages();
    if (!editor || editor.isDestroyed || !editor.isEditable || !images) return;

    const accepted: File[] = [];
    for (const file of files) {
      if (!isAllowedImageFile(file)) {
        this.deps.onNotice(`"${file.name || 'File'}" is not a JPEG, PNG, WebP, or GIF image.`);
        continue;
      }
      const refused = images.refusal?.(file) ?? null;
      if (refused) {
        this.deps.onNotice(refused);
        continue;
      }
      accepted.push(file);
    }

    if (accepted.length > MAX_UPLOAD_FILES) {
      this.deps.onNotice(`At most ${MAX_UPLOAD_FILES} images can be uploaded at once.`);
    }

    const currentGen = this.generation;
    const batch = accepted.slice(0, MAX_UPLOAD_FILES).map((file): InternalItem => ({
      entry: {
        id: randomUuid(),
        name: file.name || 'Image',
        progress: 0,
        failed: false,
        error: null,
      },
      file,
      abort: new AbortController(),
      generation: currentGen,
    }));
    if (batch.length === 0) return;

    const insertPos = pos ?? editor.state.selection.to;
    for (const item of batch) this.items.set(item.entry.id, item);
    this.emit();

    editor.view.dispatch(
      changePlaces(editor.state.tr, {
        add: batch.map((item) => ({ id: item.entry.id, pos: insertPos })),
      }),
    );

    for (const item of batch) {
      void this.run(item);
    }
  }

  retry(id: string): void {
    const editor = this.deps.getEditor();
    if (!editor || editor.isDestroyed || !editor.isEditable) return;
    const item = this.items.get(id);
    if (!item?.entry.failed) return;
    item.abort = new AbortController();
    item.entry.failed = false;
    item.entry.progress = 0;
    item.entry.error = null;
    this.emit();
    void this.run(item);
  }

  cancel(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    item.abort.abort();
    this.removeIds([id]);
  }

  cancelAll(): void {
    // Advance generation even if no items are queued so any late-resolving promise from the old
    // document can never insert into the new document.
    this.generation += 1;
    const ids = [...this.items.keys()];
    if (ids.length === 0) return;
    for (const item of this.items.values()) {
      item.abort.abort();
    }
    this.removeIds(ids);
  }

  private removeIds(ids: string[]): void {
    for (const id of ids) this.items.delete(id);
    this.emit();
    const editor = this.deps.getEditor();
    if (editor && !editor.isDestroyed) {
      editor.view.dispatch(changePlaces(editor.state.tr, { remove: ids }));
    }
  }

  private async run(item: InternalItem): Promise<void> {
    const images = this.deps.getImages();
    if (!images) {
      this.removeIds([item.entry.id]);
      return;
    }
    const { signal } = item.abort;
    try {
      const result = await images.upload(item.file, {
        signal,
        onProgress: (fraction) => {
          if (signal.aborted || item.generation !== this.generation) return;
          item.entry.progress = Math.max(0, Math.min(1, fraction));
          this.emit();
        },
      });
      if (signal.aborted || item.generation !== this.generation) return;
      this.completeInsert(item, result);
    } catch (err) {
      if (signal.aborted || item.generation !== this.generation) return;
      const message = err instanceof Error && err.message.trim() ? err.message.trim() : 'Upload failed.';
      item.entry.failed = true;
      item.entry.error = message;
      this.emit();
    }
  }

  private completeInsert(item: InternalItem, result: { src: string; width: number; height: number }): void {
    const editor = this.deps.getEditor();
    const id = item.entry.id;
    if (item.generation !== this.generation) return;
    if (!editor || editor.isDestroyed || !editor.isEditable) {
      this.removeIds([id]);
      return;
    }

    const { state } = editor;
    const imageType = state.schema.nodes.image;
    const node = imageType.create({
      src: result.src,
      alt: item.entry.name || null,
      title: null,
      width: result.width > 0 ? result.width : null,
      height: result.height > 0 ? result.height : null,
    });

    const isSoleEmptyParagraph =
      state.doc.childCount === 1 &&
      state.doc.firstChild?.type.name === 'paragraph' &&
      state.doc.firstChild.childCount === 0;

    let at: number;
    let tr: Transaction;
    if (isSoleEmptyParagraph) {
      at = 0;
      tr = state.tr.replaceWith(0, state.doc.content.size, node);
    } else {
      at = blockBoundaryFor(state.doc, placeOf(state, id) ?? state.doc.content.size, imageType);
      tr = state.tr.insert(at, node);
    }

    // Preserve selection order for any sibling uploads queued at the same boundary.
    const ids = [...this.items.keys()];
    const myIndex = ids.indexOf(id);
    const move: PendingPlace[] = [];
    for (const [idx, otherId] of ids.entries()) {
      if (otherId === id) continue;
      const otherPos = placeOf(state, otherId);
      if (otherPos === undefined) continue;
      if (blockBoundaryFor(state.doc, otherPos, imageType) === at) {
        move.push({ id: otherId, pos: idx < myIndex ? at : at + node.nodeSize });
      }
    }

    this.items.delete(id);
    // Dispatch the insertion FIRST so `onChange` receives the new image before `onBusyChange(false)`.
    editor.view.dispatch(changePlaces(tr, { remove: [id], move }));
    this.emit();
  }
}
