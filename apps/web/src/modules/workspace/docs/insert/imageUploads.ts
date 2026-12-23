// The images that are on their way into one editor: upload, complete, register on this document, and
// only then insert. Nothing is in the document until the server holds the image for it.
import type { Editor } from '@tiptap/core';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { completeBlob, cancelBlob, hashUploadFile } from '../../../../api/clients/blobs';
import { putBytesWithProgress } from '../../../../api/clients/presignedPut';
import { initWorkspaceUpload, registerAssetImage, type AssetImageResponse } from '../../../../api/clients/workspaceFiles';
import { formatUserFacingError } from '../../../../api/errors';
import type { FetchLike, Transport } from '../../../../api/http';
import { uploadRefusal, type UploadLimits } from '../../../../api/uploadLimits';
import { randomUuid } from '../../../../lib/randomUuid';
import { BLOB_PREFIX } from '../editor/attributeRules';
import { insertBlock, placeForBlock } from './blockPlace';
import { limitProblem } from './limits';
import { changePlaces, placeOf, type PlaceChange } from './pendingPlaces';

export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
export const MAX_AT_ONCE = 10;
export const NOT_ADDED = 'The image was not added.';
/** The largest value the image attributes take. */
const MAX_SIDE = 10_000;
/** A paste cannot make more requests than this. */
const MAX_COPIED = 50;

export interface Upload {
  id: string;
  name: string;
  failed: boolean;
  /** Bytes on their way, 0 to 1. */
  progress: number;
  error: string | null;
}

export interface UploadDeps {
  editor: Editor;
  assetId: string;
  transport: Transport;
  external: FetchLike;
  limits: () => UploadLimits;
  say: (message: string) => void;
  /** Whether the editor still shows the document it was made for. */
  isCurrent: () => boolean;
}

interface Item {
  view: Upload;
  file: File;
  abort: AbortController;
  blobId: string | null;
  completed: boolean;
}

/** The size the image is shown at: its own, made smaller to the rules when it is larger. */
export function fitted(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** One undo step of its own: not merged with what was typed just before or after. */
export function ownUndoStep(editor: Editor): void {
  yUndoPluginKey.getState(editor.state)?.undoManager?.stopCapturing();
}

export class ImageUploads {
  private items = new Map<string, Item>();
  private list: readonly Upload[] = [];
  private listeners = new Set<() => void>();
  /** Opens the file choice; the overlay holds the input. */
  choose: () => void = () => {};

  constructor(private readonly deps: UploadDeps) {}

  subscribe = (run: () => void) => {
    this.listeners.add(run);
    return () => void this.listeners.delete(run);
  };

  snapshot = () => this.list;

  private emit(): void {
    this.list = [...this.items.values()].map((item) => ({ ...item.view }));
    for (const run of this.listeners) run();
  }

  get assetId(): string {
    return this.deps.assetId;
  }

  canInsert(): boolean {
    const { editor, isCurrent } = this.deps;
    return !editor.isDestroyed && editor.isEditable && isCurrent();
  }

  /**
   * Registers images of other documents on this one, so that they may be inserted here. Answers with
   * the blobs that could not be.
   */
  async adopt(images: readonly (readonly [blobId: string, sourceAssetId: string])[]): Promise<Set<string>> {
    const { transport, assetId } = this.deps;
    const failed = new Set(images.slice(MAX_COPIED).map(([blobId]) => blobId));
    await Promise.all(
      images.slice(0, MAX_COPIED).map(async ([blobId, sourceAssetId]) => {
        await registerAssetImage(transport, assetId, { blobId, sourceAssetId }).catch(() => failed.add(blobId));
      }),
    );
    return failed;
  }

  add(files: Iterable<File>, pos: number): void {
    if (!this.canInsert()) return;
    const { say, limits, editor } = this.deps;
    const taken: File[] = [];
    for (const file of files) {
      const refusal = IMAGE_TYPES.includes(file.type)
        ? uploadRefusal(file, limits())
        : `"${file.name}" is not a JPEG, PNG, WebP or GIF image.`;
      if (refusal) say(refusal);
      else taken.push(file);
    }
    if (taken.length > MAX_AT_ONCE) say(`Only ${MAX_AT_ONCE} images can be added at a time.`);
    const added = taken.slice(0, MAX_AT_ONCE).map((file): Item => {
      const view = { id: randomUuid(), name: file.name, failed: false, progress: 0, error: null };
      return { view, file, abort: new AbortController(), blobId: null, completed: false };
    });
    if (added.length === 0) return;
    for (const item of added) this.items.set(item.view.id, item);
    this.emit();
    editor.view.dispatch(changePlaces(editor.state.tr, { add: added.map((item) => ({ id: item.view.id, pos })) }));
    for (const item of added) void this.run(item);
  }

  retry(id: string): void {
    const item = this.items.get(id);
    if (!item?.view.failed) return;
    // A blob that never was completed is not used again.
    if (!item.completed) this.dropBlob(item);
    item.abort = new AbortController();
    Object.assign(item.view, { failed: false, progress: 0, error: null });
    this.emit();
    void this.run(item);
  }

  /** Cancels a running upload, or takes away a failed one. */
  cancel(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    item.abort.abort();
    this.dropBlob(item);
    this.remove([id]);
  }

  /** Ends every upload that is not in the document. `tell` when the person still waits for one. */
  cancelAll(tell: boolean): void {
    const ids = [...this.items.keys()];
    if (ids.length === 0) return;
    for (const item of this.items.values()) {
      item.abort.abort();
      this.dropBlob(item);
    }
    if (tell) this.deps.say(NOT_ADDED);
    this.remove(ids);
  }

  private dropBlob(item: Item): void {
    if (item.blobId) void cancelBlob(this.deps.transport, item.blobId).catch(() => {});
    item.blobId = null;
    item.completed = false;
  }

  private remove(ids: string[]): void {
    for (const id of ids) this.items.delete(id);
    this.emit();
    const { editor } = this.deps;
    if (!editor.isDestroyed) editor.view.dispatch(changePlaces(editor.state.tr, { remove: ids }));
  }

  private async run(item: Item): Promise<void> {
    const { transport, external, assetId, say } = this.deps;
    const { signal } = item.abort;
    try {
      if (!item.completed) {
        const { bytes, sha256 } = await hashUploadFile(item.file, signal);
        const { name: filename, type: contentType, size: sizeBytes } = item.file;
        const body = { assetId, filename, contentType, sizeBytes, sha256 };
        const created = await initWorkspaceUpload(transport, body, signal);
        item.blobId = created.blob.id;
        await putBytesWithProgress(external, created.upload, bytes, {
          signal,
          onProgress: (fraction) => {
            item.view.progress = fraction;
            this.emit();
          },
        });
        await completeBlob(transport, created.blob.id, signal);
        item.completed = true;
      }
      const image = await registerAssetImage(transport, assetId, { blobId: item.blobId! }, signal);
      if (!signal.aborted) this.insert(item, image);
    } catch (err) {
      if (signal.aborted) return;
      if (!this.canInsert()) {
        say(NOT_ADDED);
        this.remove([item.view.id]);
        return;
      }
      Object.assign(item.view, { failed: true, error: formatUserFacingError(err, 'The upload failed.') });
      this.emit();
    }
  }

  private insert(item: Item, image: AssetImageResponse): void {
    const { editor, say } = this.deps;
    const { id } = item.view;
    if (!this.canInsert()) {
      say(NOT_ADDED);
      this.remove([id]);
      return;
    }
    const { state } = editor;
    const type = state.schema.nodes.image;
    const node = type.create({ src: BLOB_PREFIX + image.blobId, ...fitted(image.width, image.height) });
    const { tr, at } = insertBlock(state, placeOf(state, id) ?? state.doc.content.size, node);
    const problem = limitProblem(state.doc, tr.doc);
    if (problem) {
      say(problem);
      this.remove([id]);
      return;
    }
    // Those still to come for this place stay in the order they were chosen in.
    const ids = [...this.items.keys()];
    const move: NonNullable<PlaceChange['move']> = [];
    for (const [index, other] of ids.entries()) {
      const pos = other === id ? undefined : placeOf(state, other);
      if (pos === undefined || placeForBlock(state.doc, pos, type) !== at) continue;
      move.push({ id: other, pos: index < ids.indexOf(id) ? at : at + node.nodeSize });
    }
    this.items.delete(id);
    this.emit();
    ownUndoStep(editor);
    editor.view.dispatch(changePlaces(tr, { remove: [id], move }));
    ownUndoStep(editor);
  }
}

/** For the toolbar's button and the item of the `/` menu. */
export const canAddImage = (editor: Editor): boolean => editor.isEditable;

const controllers = new WeakMap<Editor, ImageUploads>();

export const uploadsOf = (editor: Editor): ImageUploads | undefined => controllers.get(editor);

export function createUploads(deps: UploadDeps): ImageUploads {
  const uploads = new ImageUploads(deps);
  controllers.set(deps.editor, uploads);
  return uploads;
}
