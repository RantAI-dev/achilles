// The open document on the demo door, with real image blobs and the other person's changes.
import { act, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { demoRuntime } from '../../../../../api/demoRuntime';
import { completeBlob, hashUploadFile, putUploadedBytes } from '../../../../../api/clients/blobs';
import { initWorkspaceUpload, registerAssetImage } from '../../../../../api/clients/workspaceFiles';
import { createFetchTransport } from '../../../../../api/http';
import { loadDocCodec, type PmNode, type Violation } from '../../../../../lib/docCodec';
import { LAUNCH_ID, openScreen, type Screen, type ScreenOptions } from '../../__tests__/screenHarness';

export { LAUNCH_ID };

/** A file that starts like a PNG of this size: all the server reads of it. */
export function pngFile(name: string, width = 640, height = 480): File {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  return new File([bytes], name, { type: 'image/png' });
}

/** happy-dom's observer never reports. This one says "near", at once or when the test calls `arrive`. */
export function observeViewport(atOnce = true) {
  const real = globalThis.IntersectionObserver;
  const waiting: (() => void)[] = [];
  class Observer {
    constructor(private readonly run: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() {
      const report = () => this.run([{ isIntersecting: true }]);
      if (atOnce) queueMicrotask(report);
      else waiting.push(report);
    }
    unobserve() {}
    disconnect() {}
  }
  const set = (value: unknown) => {
    window.IntersectionObserver = globalThis.IntersectionObserver = value as typeof IntersectionObserver;
  };
  set(Observer);
  return { arrive: () => waiting.splice(0).forEach((report) => report()), restore: () => set(real) };
}

export const demoTransport = () => createFetchTransport({ fetch: demoRuntime!.fetch, baseUrl: '' });

/** Uploads an image, and registers it on `assetId` when one is given. */
export async function uploadImage(assetId: string | null, name = 'venue.png', width = 640, height = 480) {
  const transport = demoTransport();
  const file = pngFile(name, width, height);
  const { bytes, sha256 } = await hashUploadFile(file);
  const created = await initWorkspaceUpload(transport, {
    assetId: assetId ?? LAUNCH_ID,
    filename: name,
    contentType: file.type,
    sizeBytes: file.size,
    sha256,
  });
  await putUploadedBytes(demoRuntime!.fetch, created.upload, bytes);
  await completeBlob(transport, created.blob.id);
  if (assetId) await registerAssetImage(transport, assetId, { blobId: created.blob.id });
  return { blobId: created.blob.id, src: `/v1/blobs/${created.blob.id}` };
}

export const textBox = () => document.querySelector<HTMLElement>('[data-doc-screen] .ProseMirror')!;
export const editorOf = () => (textBox() as unknown as { editor: Editor }).editor;

export async function opened(options: ScreenOptions = {}): Promise<Screen> {
  const doc = openScreen({ lines: ['Launch plan', 'Venue'], ...options });
  await screen.findByRole('button', { name: 'Editor options' });
  await waitFor(() => {
    if (!textBox()) throw new Error('no editor yet');
  });
  await doc.settle();
  return doc;
}

/** The end of the text of the top-level block `index`. */
export function endOfBlock(editor: Editor, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += editor.state.doc.child(i).nodeSize;
  return pos + editor.state.doc.child(index).nodeSize - 1;
}

export function place(position: number, to = position): void {
  act(() => void editorOf().commands.setTextSelection({ from: position, to }));
}

export const ydoc = (editor: Editor = editorOf()) => (ySyncPluginKey.getState(editor.state) as { doc: Y.Doc }).doc;
/** State vector and delete set: what a test compares to say that nothing was written. */
export const written = () => Y.snapshot(ydoc());
export const unchanged = (before: Y.Snapshot) => Y.equalSnapshots(before, written());

export const blocks = (editor: Editor = editorOf()): PmNode[] => (editor.getJSON() as PmNode).content ?? [];

export async function violations(editor: Editor = editorOf()): Promise<Violation[]> {
  const codec = await loadDocCodec();
  return codec.validateDoc(editor.getJSON() as PmNode);
}
