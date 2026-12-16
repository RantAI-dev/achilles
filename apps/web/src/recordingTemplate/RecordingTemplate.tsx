import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { RoomLike } from './roomLike';
import { readTemplateParams } from './params';
import { nextPaint } from './recordingSignals';
import { startRoomSession, type ViewState } from './roomSession';
import { RecordingView } from './RecordingView';

export interface RecordingTemplateProps {
  room: RoomLike;
  /** The page's query string: `url` and `token`. */
  search: string;
  log: (line: string) => void;
  reportError: (message: string) => void;
  waitForPaint?: () => Promise<void>;
}

export function RecordingTemplate({
  room,
  search,
  log,
  reportError,
  waitForPaint = nextPaint,
}: RecordingTemplateProps) {
  const [state, setState] = useState<ViewState>({ phase: 'connecting' });
  // The session reads the latest callbacks, so new function identities from the parent never reconnect.
  const callbacks = useRef({ log, reportError, waitForPaint });
  callbacks.current = { log, reportError, waitForPaint };

  useEffect(() => {
    const result = readTemplateParams(search);
    if (!result.ok) {
      callbacks.current.reportError(result.logLine);
      setState({ phase: 'error', reason: result.reason });
      return;
    }
    return startRoomSession({
      room,
      url: result.params.url,
      token: result.params.token,
      container: document.body,
      log: (line) => callbacks.current.log(line),
      reportError: (message) => callbacks.current.reportError(message),
      waitForPaint: () => callbacks.current.waitForPaint(),
      // Committed before the paint wait starts, so START follows the frame it describes.
      onState: (next) => flushSync(() => setState(next)),
    });
  }, [room, search]);

  return <RecordingView state={state} />;
}
