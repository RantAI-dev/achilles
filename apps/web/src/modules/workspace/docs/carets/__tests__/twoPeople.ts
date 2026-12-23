// Two people in one document over the real sessions and the fake room, each with an editor that has
// the carets. Frames of the screen run when a test says so.
import type { Editor } from '@tiptap/core';
import { fragmentOf } from '../../../../../lib/docSync/__tests__/support/docs';
import { Harness, type Tab } from '../../../../../lib/docSync/__tests__/support/harness';
import * as wire from '../../../../../lib/docSync/__tests__/support/wire';
import type { PeerAwareness } from '../../../../../lib/docSync/types';
import { followSession } from '../../editor/docEditor';
import type { DocEditorHandle } from '../../editor/parts';
import { cursorState } from '../cursorState';
import type { CaretEnv } from '../env';
import { caretsExtension } from '../extension';
import { cursorAt } from '../positions';

const following: DocEditorHandle[] = [];

export function leave(): void {
  for (const one of following.splice(0)) one.destroy();
  document.body.innerHTML = '';
}

export function person(h: Harness, userId: string, tab: Tab = h.tab(userId)) {
  const session = tab.open();
  let frames: (() => void)[] = [];
  const env: CaretEnv = {
    clock: h.clock,
    visible: () => tab.visible,
    onVisibility: (run) => tab.deps.page.onChange(run),
    frame: (run) => {
      frames.push(run);
      return () => {
        frames = frames.filter((other) => other !== run);
      };
    },
  };
  const element = document.body.appendChild(document.createElement('div'));
  const follow = followSession(session, { element, extensions: () => [caretsExtension(session, env)] });
  following.push(follow);
  const editor = () => follow.getEditor()!;

  return {
    tab,
    session,
    follow,
    env,
    editor,
    /** How many frames of the screen wait. */
    waiting: () => frames.length,
    draw() {
      for (const run of frames.splice(0)) run();
    },
    /** Puts the caret or a selection in the text, as a click or a drag does. */
    select(from: number, to = from) {
      editor().view.dom.focus();
      editor().commands.setTextSelection({ from, to });
    },
    carets: () => [...editor().view.dom.querySelectorAll<HTMLElement>('[data-doc-caret]')],
    /** Every awareness state this person's browser sent, null for a clear. */
    sent: () =>
      tab.sockets.flatMap((socket) =>
        socket.conn
          .framesOf(wire.TAG.awareness)
          .map((frame) => (frame.bytes.length === 1 ? null : (JSON.parse(wire.fromUtf8(frame.bytes.slice(1))) as unknown))),
      ),
  };
}

export type Person = ReturnType<typeof person>;

export async function two(lines?: string[]) {
  const h = new Harness({ lines });
  const ada = person(h, 'ada');
  const grace = person(h, 'grace');
  await h.settle();
  /** Frames go out, arrive and are drawn. */
  const sync = async () => {
    await h.advance(200);
    ada.draw();
    grace.draw();
  };
  await sync();
  return { h, ada, grace, sync };
}

/** The text of the block in front of a caret. */
export function before(editor: Editor, caret: Element): string {
  const pos = editor.view.posAtDOM(caret, 0);
  const $pos = editor.state.doc.resolve(pos);
  return editor.state.doc.textBetween($pos.start(), pos);
}

/** The state another client would send for a caret at `position` of this editor. */
export function stateAt(editor: Editor, position: number): Record<string, unknown> {
  editor.commands.setTextSelection(position);
  return JSON.parse(JSON.stringify(cursorState(cursorAt(editor.state)!))) as Record<string, unknown>;
}

export const stranger = (connId: string, state: Record<string, unknown> | null, more: Partial<PeerAwareness> = {}) => ({
  connId,
  userId: connId,
  displayName: `Person ${connId}`,
  role: 'editor' as const,
  state,
  ...more,
});

export const roomText = (h: Harness) => fragmentOf(h.room.doc).toString();
