import { useSyncExternalStore } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

/**
 * A request to open one file, made from outside the Workspace module (a notification).
 * `navigateToEntity('workspace', id)` only opens files the context holds, so a server file
 * is asked for here instead and the Workspace module opens it as the Drive does.
 */
let requestedAssetId: string | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

export function getWorkspaceAssetRequest(): string | null {
  return requestedAssetId;
}

export function subscribeWorkspaceAssetRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setWorkspaceAssetRequest(assetId: string): void {
  if (requestedAssetId === assetId) return;
  requestedAssetId = assetId;
  emit();
}

export function clearWorkspaceAssetRequest(): void {
  if (requestedAssetId === null) return;
  requestedAssetId = null;
  emit();
}

export function resetWorkspaceAssetRequest(): void {
  clearWorkspaceAssetRequest();
}

registerStoreReset(resetWorkspaceAssetRequest);

/** The file an outside caller asked the Workspace module to open, or null. */
export function useWorkspaceAssetRequest(): string | null {
  return useSyncExternalStore(
    subscribeWorkspaceAssetRequest,
    getWorkspaceAssetRequest,
    getWorkspaceAssetRequest
  );
}
