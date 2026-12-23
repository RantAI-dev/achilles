import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { PmNode } from '../../../lib/docCodec';
import { DOC_PARTS } from './docParts';
import { followSession } from './editor/docEditor';
import type { DocEditorEvent, DocEditorHandle, DocPartContext } from './editor/parts';
import { TextAttributes } from './textAttributes';
import { TextKeys } from './textKeys';

export interface EditorNoticeState {
  broken: boolean;
  changeTooLarge: boolean;
  stepTooLarge: PmNode[] | null;
  textLost: PmNode[] | null;
}

export type DismissibleNotice = 'changeTooLarge' | 'stepTooLarge' | 'textLost';

export const NO_NOTICES: EditorNoticeState = { broken: false, changeTooLarge: false, stepTooLarge: null, textLost: null };

export function nextNotices(
  state: EditorNoticeState,
  event: DocEditorEvent | { kind: 'dismiss'; notice: DismissibleNotice },
): EditorNoticeState {
  switch (event.kind) {
    case 'broken':
    case 'mended':
      return { ...state, broken: event.kind === 'broken' };
    case 'changeTooLarge':
      return { ...state, changeTooLarge: true };
    // A second loss must not replace the first: this is the only copy of both.
    case 'stepTooLarge': {
      const known = state.stepTooLarge ?? [];
      // A refused step stays the next one, so trying it again hands over the same text.
      if (JSON.stringify(known.slice(-event.text.length)) === JSON.stringify(event.text)) return state;
      return { ...state, stepTooLarge: [...known, ...event.text] };
    }
    case 'textLost':
      return { ...state, textLost: [...(state.textLost ?? []), ...event.text] };
    case 'dismiss':
      return { ...state, [event.notice]: NO_NOTICES[event.notice] };
  }
}

const noSubscribe = () => () => {};
const noEditor = () => null;

/** The editor of `context.session`, drawn into the element that takes `host`. */
export function useDocEditor(context: DocPartContext) {
  const host = useRef<HTMLDivElement>(null);
  const [handle, setHandle] = useState<DocEditorHandle | null>(null);
  const [notices, report] = useReducer(nextNotices, NO_NOTICES);
  const latest = useRef(context);
  latest.current = context;
  const { session } = context;

  useEffect(() => {
    const next = followSession(session, {
      element: host.current!,
      extensions: (doc) => [
        TextKeys,
        TextAttributes,
        ...DOC_PARTS.flatMap((part) => part.extensions?.(latest.current, doc) ?? []),
      ],
    });
    next.onEvent(report);
    setHandle(next);
    return () => next.destroy();
  }, [session]);

  const editor = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getEditor ?? noEditor);
  const dismiss = useCallback((notice: DismissibleNotice) => report({ kind: 'dismiss', notice }), []);
  return { host, editor, notices, dismiss };
}
