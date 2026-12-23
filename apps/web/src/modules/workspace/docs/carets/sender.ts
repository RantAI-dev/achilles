// When this person's caret is sent and when it is taken back. The session holds the pace of the frames.
import type { DocClock } from '../../../../lib/docSync/types';
import { cursorState, sameCursor, type CaretCursor } from './cursorState';

/** How long the others still see the caret after the editor lost the focus. */
export const HELD_MS = 30_000;

export interface SenderOptions {
  send(state: Record<string, unknown> | null): void;
  clock: DocClock;
  visible(): boolean;
}

export interface CaretSender {
  /** `active`: the caret is in the text now. `cursor` is asked only when it may be sent. */
  update(active: boolean, cursor: () => CaretCursor | null): void;
  destroy(): void;
}

export function createCaretSender({ send, clock, visible }: SenderOptions): CaretSender {
  let sent: CaretCursor | null = null;
  let idle: unknown = null;
  let destroyed = false;

  const stopWaiting = () => {
    if (idle !== null) clock.clearTimeout(idle);
    idle = null;
  };
  const clear = () => {
    stopWaiting();
    if (!sent) return;
    sent = null;
    send(null);
  };

  return {
    update(active, cursor) {
      if (destroyed) return;
      if (!visible()) return clear();
      if (active) stopWaiting();
      else if (!sent) return;
      else idle ??= clock.setTimeout(clear, HELD_MS);
      const next = cursor();
      if (!next) return clear();
      if (sent && sameCursor(sent, next)) return;
      sent = next;
      send(cursorState(next));
    },
    destroy() {
      clear();
      destroyed = true;
    },
  };
}
