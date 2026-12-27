// The opt-ins to the new document, sheet and slide screens, each kept for this browser. They give no right:
// who may write comes from the document socket.
import { useEffect, useSyncExternalStore } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import type { AssetResponse } from '../../../api/clients/workspace';
import { isRefused } from '../../../api/errors';

export const CHOICE_KEY = 'achilles.docEditor';
export const SHEET_CHOICE_KEY = 'achilles.sheetEditor';
export const SLIDE_CHOICE_KEY = 'achilles.slideEditor';

/** One screen a browser may choose: where the choice is kept and the parameter that sets it. */
function browserChoice(key: string, param: string) {
  const listeners = new Set<() => void>();
  const isOn = (): boolean => {
    try {
      return localStorage.getItem(key) === 'on';
    } catch {
      return false;
    }
  };
  const set = (on: boolean): void => {
    try {
      if (on) localStorage.setItem(key, 'on');
      else localStorage.removeItem(key);
    } catch {
      // Storage that fails means off.
    }
    for (const run of listeners) run();
  };
  return {
    isOn,
    set,
    subscribe(run: () => void): () => void {
      listeners.add(run);
      return () => listeners.delete(run);
    },
    /** Remembers `?<param>=on` or `=off` and takes it out of the address. */
    takeParam(): void {
      const url = new URL(window.location.href);
      const value = url.searchParams.get(param);
      if (value !== 'on' && value !== 'off') return;
      url.searchParams.delete(param);
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
      set(value === 'on');
    },
  };
}

const docChoice = browserChoice(CHOICE_KEY, 'doc-editor');
const sheetChoice = browserChoice(SHEET_CHOICE_KEY, 'sheet-editor');
const slideChoice = browserChoice(SLIDE_CHOICE_KEY, 'slide-editor');

export const isDocEditorOn = docChoice.isOn;
export const setDocEditorOn = docChoice.set;
export const takeDocEditorParam = docChoice.takeParam;
export const isSheetEditorOn = sheetChoice.isOn;
export const setSheetEditorOn = sheetChoice.set;
export const isSlideEditorOn = slideChoice.isOn;
export const setSlideEditorOn = slideChoice.set;

function useOffered(choice: ReturnType<typeof browserChoice>): boolean {
  const on = useSyncExternalStore(choice.subscribe, choice.isOn);
  const { canAccess } = useAccess();
  // Here and not where a file opens: a menu elsewhere must not offer what the address switched off.
  useEffect(choice.takeParam, [choice]);
  return on && canAccess('docs.versions');
}

/** Whether a file of the kind opens in its new screen, before there is a file to ask about. */
export const useOpensNewDocs = (): boolean => useOffered(docChoice);
export const useOpensNewSheets = (): boolean => useOffered(sheetChoice);
export const useOpensNewSlides = (): boolean => useOffered(slideChoice);

/**
 * `asset` is the normal read's answer: a share link alone gives no document role, so it keeps the old
 * screen. `docs.versions` is the door of the document socket, which both kinds use.
 */
function useShows(
  choice: ReturnType<typeof browserChoice>,
  kind: AssetResponse['kind'],
  asset: AssetResponse | undefined,
  readError: unknown,
): boolean {
  const offered = useOffered(choice);
  return offered && asset?.kind === kind && !isRefused(readError);
}

/** Whether the new screen shows for this file. */
export const useShowsDocScreen = (asset: AssetResponse | undefined, readError: unknown): boolean =>
  useShows(docChoice, 'doc', asset, readError);

export const useShowsSheetScreen = (asset: AssetResponse | undefined, readError: unknown): boolean =>
  useShows(sheetChoice, 'sheet', asset, readError);

export const useShowsSlideScreen = (asset: AssetResponse | undefined, readError: unknown): boolean =>
  useShows(slideChoice, 'slide', asset, readError);
