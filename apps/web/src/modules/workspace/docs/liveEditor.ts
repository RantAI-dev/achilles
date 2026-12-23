// The opt-in to the new document screen, kept for this browser. It gives no right: who may write
// comes from the document socket.
import { useEffect, useSyncExternalStore } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import type { AssetResponse } from '../../../api/clients/workspace';
import { isRefused } from '../../../api/errors';

export const CHOICE_KEY = 'achilles.docEditor';
const PARAM = 'doc-editor';

const listeners = new Set<() => void>();

function subscribe(run: () => void): () => void {
  listeners.add(run);
  return () => listeners.delete(run);
}

export function isDocEditorOn(): boolean {
  try {
    return localStorage.getItem(CHOICE_KEY) === 'on';
  } catch {
    return false;
  }
}

export function setDocEditorOn(on: boolean): void {
  try {
    if (on) localStorage.setItem(CHOICE_KEY, 'on');
    else localStorage.removeItem(CHOICE_KEY);
  } catch {
    // Storage that fails means off.
  }
  for (const run of listeners) run();
}

/** Remembers `?doc-editor=on` or `=off` and takes it out of the address. */
export function takeDocEditorParam(): void {
  const url = new URL(window.location.href);
  const value = url.searchParams.get(PARAM);
  if (value !== 'on' && value !== 'off') return;
  url.searchParams.delete(PARAM);
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  setDocEditorOn(value === 'on');
}

/**
 * Whether the new screen shows for this file. `asset` is the normal read's answer: a share link
 * alone gives no document role, so it keeps the old screen.
 */
export function useShowsDocScreen(asset: AssetResponse | undefined, readError: unknown): boolean {
  const on = useSyncExternalStore(subscribe, isDocEditorOn);
  const { canAccess } = useAccess();
  useEffect(takeDocEditorParam, []);
  return on && asset?.kind === 'doc' && !isRefused(readError) && canAccess('docs.versions');
}
