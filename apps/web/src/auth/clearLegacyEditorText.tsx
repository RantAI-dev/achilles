// Text an older version left in this tab is nobody's to read now: it is cleared when a session starts, changes or ends, and storage that refuses does not stop anyone signing in or out.
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { registerStoreReset } from '../store/resetRegistry';

const UNSENT_PREFIX = 'achilles.docSync.unsent:';
const EDITOR_CHOICE_KEYS = ['achilles.docEditor', 'achilles.sheetEditor', 'achilles.slideEditor'] as const;

export function clearLegacyEditorText(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(UNSENT_PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      try {
        sessionStorage.removeItem(key);
      } catch {}
    }
  } catch {}
  for (const key of EDITOR_CHOICE_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {}
  }
}

// Sign-out and a 401 of any request reset the stores, whether or not a session is on the screen.
registerStoreReset(clearLegacyEditorText);

export function LegacyEditorTextCleared({ userId, demo, children }: { userId: string; demo: boolean; children: ReactNode }) {
  const [clearedFor, setClearedFor] = useState<string | null>(null);
  useLayoutEffect(() => {
    clearLegacyEditorText();
    setClearedFor(userId);
  }, [userId]);
  // The demo's people take turns in one open app, which stays mounted: a meeting goes on through a turn.
  return demo || clearedFor === userId ? children : null;
}
