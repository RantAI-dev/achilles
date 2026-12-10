import { useCallback, useSyncExternalStore } from 'react';
import { cancelBlob, uploadFile, type BlobResource } from '../../../api/clients/blobs';
import { formatUserFacingError, isApiError } from '../../../api/errors';
import type { FetchLike, Transport } from '../../../api/http';
import { registerStoreReset } from '../../../store/resetRegistry';

export const MAX_COMPOSER_ATTACHMENTS = 10;

export interface DraftAttachment {
  localId: string;
  file: File;
  status: 'uploading' | 'ready' | 'failed';
  blob?: BlobResource;
  blobId?: string;
  error?: string;
}

export interface ConversationDraft {
  text: string;
  attachments: DraftAttachment[];
  limitNote: string | null;
}

export interface DraftUploadDeps {
  transport: Transport;
  external: FetchLike;
}

const EMPTY_DRAFT: ConversationDraft = {
  text: '',
  attachments: [],
  limitNote: null,
};

const drafts = new Map<string, ConversationDraft>();
const listeners = new Set<() => void>();
const inFlightControllers = new Map<string, AbortController>();
const cancelledUploads = new Set<string>();
let activeUploadDeps: DraftUploadDeps | null = null;
let attachmentSeq = 0;
let resetGeneration = 0;

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function resolveDeps(deps?: DraftUploadDeps): DraftUploadDeps | null {
  return deps ?? activeUploadDeps;
}

function updateDraft(
  conversationId: string,
  updater: (current: ConversationDraft) => ConversationDraft
): void {
  const current = drafts.get(conversationId) ?? EMPTY_DRAFT;
  const next = updater(current);
  if (next === current) return;
  if (next.text === '' && next.attachments.length === 0 && next.limitNote === null) {
    drafts.delete(conversationId);
  } else {
    drafts.set(conversationId, next);
  }
  emit();
}

function cancelBlobBestEffort(transport: Transport, blobId: string): void {
  void cancelBlob(transport, blobId).catch((err) => {
    // 404/409 happens when the upload raced with complete or was already cleaned up.
    if (isApiError(err) && (err.status === 404 || err.status === 409)) return;
  });
}

function startAttachmentUpload(
  conversationId: string,
  localId: string,
  file: File,
  deps: DraftUploadDeps
): void {
  const gen = resetGeneration;
  const controller = new AbortController();
  inFlightControllers.set(localId, controller);

  void uploadFile(deps.transport, deps.external, file, {
    signal: controller.signal,
    onCreated: (blobId) => {
      if (gen !== resetGeneration) return;
      if (cancelledUploads.has(localId) || controller.signal.aborted) {
        cancelBlobBestEffort(deps.transport, blobId);
        return;
      }
      updateDraft(conversationId, (cur) => {
        if (!cur.attachments.some((a) => a.localId === localId)) return cur;
        return {
          ...cur,
          attachments: cur.attachments.map((a) => (a.localId === localId ? { ...a, blobId } : a)),
        };
      });
    },
  })
    .then((blob) => {
      inFlightControllers.delete(localId);
      if (gen !== resetGeneration) return;
      if (cancelledUploads.delete(localId) || controller.signal.aborted) return;
      updateDraft(conversationId, (cur) => {
        if (!cur.attachments.some((a) => a.localId === localId)) return cur;
        return {
          ...cur,
          attachments: cur.attachments.map((a) =>
            a.localId === localId
              ? { ...a, status: 'ready', blob, blobId: blob.id, error: undefined }
              : a
          ),
        };
      });
    })
    .catch((err) => {
      inFlightControllers.delete(localId);
      if (gen !== resetGeneration) return;
      if (
        cancelledUploads.delete(localId) ||
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }
      updateDraft(conversationId, (cur) => {
        if (!cur.attachments.some((a) => a.localId === localId)) return cur;
        return {
          ...cur,
          attachments: cur.attachments.map((a) =>
            a.localId === localId
              ? { ...a, status: 'failed', error: formatUserFacingError(err, 'Something went wrong. Try again.') }
              : a
          ),
        };
      });
    });
}

export function setDraftUploadDeps(deps: DraftUploadDeps | null): () => void {
  activeUploadDeps = deps;
  return () => {
    if (activeUploadDeps === deps) {
      activeUploadDeps = null;
    }
  };
}

export function getDraftSnapshot(conversationId: string): ConversationDraft {
  return drafts.get(conversationId) ?? EMPTY_DRAFT;
}

export function subscribeComposerDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useConversationDraft(conversationId: string): ConversationDraft {
  const getSnapshot = useCallback(() => getDraftSnapshot(conversationId), [conversationId]);
  return useSyncExternalStore(subscribeComposerDrafts, getSnapshot, getSnapshot);
}

export function setDraftText(conversationId: string, text: string): void {
  updateDraft(conversationId, (cur) => (cur.text === text ? cur : { ...cur, text }));
}

export function clearDraft(conversationId: string): void {
  if (!drafts.has(conversationId)) return;
  drafts.delete(conversationId);
  emit();
}

/** Stages `files` in `conversationId`'s draft (up to the 10-file limit) and starts their uploads. */
export function stageFiles(conversationId: string, files: File[], deps?: DraftUploadDeps): void {
  if (files.length === 0) return;

  const current = getDraftSnapshot(conversationId);
  const remaining = MAX_COMPOSER_ATTACHMENTS - current.attachments.length;
  if (remaining <= 0) {
    updateDraft(conversationId, (cur) => ({
      ...cur,
      limitNote: `You can attach up to ${MAX_COMPOSER_ATTACHMENTS} files per message.`,
    }));
    return;
  }

  const accepted = files.slice(0, remaining);
  const limitNote =
    files.length > remaining
      ? `Only the first ${remaining} file(s) were added (max ${MAX_COMPOSER_ATTACHMENTS}).`
      : null;

  const resolved = resolveDeps(deps);
  const added: DraftAttachment[] = accepted.map((file) => {
    attachmentSeq += 1;
    return {
      localId: `att-${attachmentSeq}`,
      file,
      status: resolved ? 'uploading' : 'failed',
      error: resolved ? undefined : 'Upload transport is unavailable.',
    };
  });

  updateDraft(conversationId, (cur) => ({
    ...cur,
    attachments: [...cur.attachments, ...added],
    limitNote,
  }));

  if (!resolved) return;
  for (const item of added) {
    startAttachmentUpload(conversationId, item.localId, item.file, resolved);
  }
}

export function retryDraftAttachment(
  conversationId: string,
  localId: string,
  deps?: DraftUploadDeps
): void {
  const current = getDraftSnapshot(conversationId);
  const target = current.attachments.find((a) => a.localId === localId);
  const resolved = resolveDeps(deps);
  if (!target || !resolved) return;

  updateDraft(conversationId, (cur) => ({
    ...cur,
    attachments: cur.attachments.map((a) =>
      a.localId === localId
        ? { ...a, status: 'uploading', error: undefined, blobId: undefined }
        : a
    ),
  }));
  startAttachmentUpload(conversationId, localId, target.file, resolved);
}

export function removeDraftAttachment(
  conversationId: string,
  localId: string,
  deps?: DraftUploadDeps
): void {
  const current = getDraftSnapshot(conversationId);
  const target = current.attachments.find((a) => a.localId === localId);
  if (!target) return;

  updateDraft(conversationId, (cur) => ({
    ...cur,
    attachments: cur.attachments.filter((a) => a.localId !== localId),
    limitNote: null,
  }));

  const resolved = resolveDeps(deps);
  if (target.status === 'uploading') {
    cancelledUploads.add(localId);
    const controller = inFlightControllers.get(localId);
    inFlightControllers.delete(localId);
    controller?.abort();
    if (target.blobId && resolved) {
      cancelBlobBestEffort(resolved.transport, target.blobId);
    }
  } else if (target.status === 'failed' && target.blobId && resolved) {
    cancelBlobBestEffort(resolved.transport, target.blobId);
  }
}

export function resetComposerDrafts(): void {
  resetGeneration += 1;
  for (const controller of inFlightControllers.values()) {
    controller.abort();
  }
  inFlightControllers.clear();
  cancelledUploads.clear();
  if (drafts.size === 0) return;
  drafts.clear();
  emit();
}

registerStoreReset(resetComposerDrafts);
