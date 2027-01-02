// Text an older version left in this tab is nobody's to read now: it is cleared when a session starts, changes or ends, and storage that refuses does not stop anyone signing in or out.
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';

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

export function LegacyEditorTextCleared({ userId, children }: { userId: string; children: ReactNode }) {
  const [clearedFor, setClearedFor] = useState<string | null>(null);
  useLayoutEffect(() => {
    clearLegacyEditorText();
    setClearedFor(userId);
  }, [userId]);
  useEffect(() => () => clearLegacyEditorText(), []);
  return clearedFor === userId ? children : null;
}
