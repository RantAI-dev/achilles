import { registerStoreReset } from '../../../store/resetRegistry';
import type { WorkCommandEntry } from './types';

const EMPTY_ENTRIES: readonly WorkCommandEntry[] = [];

const entriesBySurface = new Map<string, readonly WorkCommandEntry[]>();
const surfaceListeners = new Map<string, Set<() => void>>();

/** One origin per work item, and one created item per source event. */
const sourceOriginByKey = new Map<string, string>();
const originSourceKeyByItem = new Map<string, string>();

/** Idempotency for confirmed Copilot commands. */
const executedCommandItems = new Map<string, string>();
const inFlightCommands = new Set<string>();
const supersededCommandIds = new Set<string>();

function notify(surfaceKey: string): void {
  for (const listener of [...(surfaceListeners.get(surfaceKey) ?? [])]) listener();
}

export function subscribeWorkCommandSurface(surfaceKey: string, listener: () => void): () => void {
  let set = surfaceListeners.get(surfaceKey);
  if (!set) {
    set = new Set();
    surfaceListeners.set(surfaceKey, set);
  }
  set.add(listener);
  return () => {
    const current = surfaceListeners.get(surfaceKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) surfaceListeners.delete(surfaceKey);
  };
}

export function workCommandSurfaceSnapshot(surfaceKey: string): readonly WorkCommandEntry[] {
  return entriesBySurface.get(surfaceKey) ?? EMPTY_ENTRIES;
}

export function writeWorkCommandSurface(
  surfaceKey: string,
  update: (entries: readonly WorkCommandEntry[]) => readonly WorkCommandEntry[]
): void {
  const next = update(entriesBySurface.get(surfaceKey) ?? EMPTY_ENTRIES);
  entriesBySurface.set(surfaceKey, next);
  notify(surfaceKey);
}

export function clearWorkCommandSurface(surfaceKey: string): void {
  if (!entriesBySurface.has(surfaceKey)) return;
  entriesBySurface.set(surfaceKey, EMPTY_ENTRIES);
  notify(surfaceKey);
}

export function getSourceOriginItem(sourceKey: string): string | undefined {
  return sourceOriginByKey.get(sourceKey);
}

export function recordSourceOrigin(sourceKey: string, itemId: string): void {
  const previous = sourceOriginByKey.get(sourceKey);
  if (previous && previous !== itemId) originSourceKeyByItem.delete(previous);
  const previousSource = originSourceKeyByItem.get(itemId);
  if (previousSource && previousSource !== sourceKey) sourceOriginByKey.delete(previousSource);
  sourceOriginByKey.set(sourceKey, itemId);
  originSourceKeyByItem.set(itemId, sourceKey);
}

export function getOriginSourceKey(itemId: string): string | undefined {
  return originSourceKeyByItem.get(itemId);
}

export function getExecutedCommandItem(commandId: string): string | undefined {
  return executedCommandItems.get(commandId);
}

export function beginCommandConfirmation(commandId: string): 'started' | 'in-flight' | 'done' {
  if (executedCommandItems.has(commandId)) return 'done';
  if (inFlightCommands.has(commandId)) return 'in-flight';
  inFlightCommands.add(commandId);
  return 'started';
}

export function finishCommandConfirmation(commandId: string, itemId: string): void {
  inFlightCommands.delete(commandId);
  executedCommandItems.set(commandId, itemId);
}

export function abortCommandConfirmation(commandId: string): void {
  inFlightCommands.delete(commandId);
}

export function supersedePreviewCommand(commandId: string): void {
  supersededCommandIds.add(commandId);
}

export function isPreviewCommandSuperseded(commandId: string): boolean {
  return supersededCommandIds.has(commandId);
}

registerStoreReset(() => {
  entriesBySurface.clear();
  sourceOriginByKey.clear();
  originSourceKeyByItem.clear();
  executedCommandItems.clear();
  inFlightCommands.clear();
  supersededCommandIds.clear();
  for (const surfaceKey of [...surfaceListeners.keys()]) notify(surfaceKey);
});
