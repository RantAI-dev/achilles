import { useSyncExternalStore } from 'react';
import { demoRuntime } from '../api/demoRuntime';
import type { WorkspaceAssetContent } from '../types/workspaceAssetContent';

/**
 * The prototype content of each file, in memory for this browser session. Seeded from the demo
 * fixtures (absent in an api-only build, where demoRuntime is null). A persona switch keeps it;
 * only the context's demo reset reseeds it, so it is deliberately not a registered store reset.
 */
export type AssetContentMap = Record<string, WorkspaceAssetContent>;

function seedContent(): AssetContentMap {
  return demoRuntime?.workspaceContent ? { ...demoRuntime.workspaceContent } : {};
}

// The fixture as loaded at start, kept apart from runtime writes: a later patch must never
// change what the fixture decided, least of all its per-file AI exclusion.
const seededContent: AssetContentMap = seedContent();
let content: AssetContentMap = { ...seededContent };
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** One file's prototype content, or undefined when the server file has none. */
export function getAssetContent(assetId: string): WorkspaceAssetContent | undefined {
  return content[assetId];
}

/** One file's seeded fixture content, untouched by runtime writes; undefined when never seeded. */
export function getSeededAssetContent(assetId: string): WorkspaceAssetContent | undefined {
  return seededContent[assetId];
}

/** Every file's prototype content, as one stable snapshot reference. */
export function getAllAssetContent(): AssetContentMap {
  return content;
}

/** Merges a patch into one file's content; undefined patch values leave the entry as it is. */
export function setAssetContent(assetId: string, patch: WorkspaceAssetContent): void {
  const merged: WorkspaceAssetContent = { ...content[assetId] };
  const target = merged as Record<string, unknown>;
  for (const key of Object.keys(patch) as (keyof WorkspaceAssetContent)[]) {
    const value = patch[key];
    if (value !== undefined) target[key] = value;
  }
  content = { ...content, [assetId]: merged };
  emit();
}

/** Back to the seeded fixture content. Called only from the context's demo reset. */
export function resetAssetContent(): void {
  content = seedContent();
  emit();
}

/** One file's prototype content, re-read when any entry changes. */
export function useAssetContent(
  assetId: string | null | undefined
): WorkspaceAssetContent | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (assetId ? content[assetId] : undefined),
    () => (assetId ? content[assetId] : undefined)
  );
}

/** All prototype content, as one stable snapshot reference. */
export function useAllAssetContent(): AssetContentMap {
  return useSyncExternalStore(subscribe, () => content, () => content);
}
