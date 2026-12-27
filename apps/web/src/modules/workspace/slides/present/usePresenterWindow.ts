/* The second window of a show: opened by a press, closed with the show, and what is offered when it is blocked. */
import { useEffect, useRef, useState } from 'react';
import { mirrorStyles } from './mirrorStyles';

/** A window that was opened empty tells nobody that it was closed, so it is asked. */
const ASK_MS = 500;

interface Props {
  title: string;
  /** Called before the window is opened or brought to the front. */
  onOpen: () => void;
  onKey: (event: KeyboardEvent) => void;
}

export function usePresenterWindow({ title, onOpen, onKey }: Props) {
  const [win, setWin] = useState<Window | null>(null);
  /** Set while the browser blocks the window: the person was told, or chose to see the notes here. */
  const [blocked, setBlocked] = useState<'told' | 'notes' | null>(null);
  const held = useRef<Window | null>(null);
  const keys = useRef(onKey);
  useEffect(() => {
    keys.current = onKey;
  });

  /** Must run inside the click or key press, or the browser blocks it. */
  const open = () => {
    onOpen();
    if (held.current && !held.current.closed) {
      held.current.focus();
      return;
    }
    const opened = window.open('', '', 'popup,width=960,height=640');
    held.current = opened;
    setWin(opened);
    setBlocked((was) => (opened ? null : (was ?? 'told')));
  };

  useEffect(() => {
    if (!win) return;
    const stop = mirrorStyles(document, win.document);
    const listen = (event: KeyboardEvent) => keys.current(event);
    win.addEventListener('keydown', listen, true);
    const ask = setInterval(() => {
      if (!win.closed) return;
      held.current = null;
      setWin(null);
    }, ASK_MS);
    return () => {
      clearInterval(ask);
      win.removeEventListener('keydown', listen, true);
      stop();
    };
  }, [win]);

  useEffect(() => {
    if (win) win.document.title = `${title} (Presenter)`;
  }, [win, title]);

  useEffect(() => {
    const close = () => held.current?.close();
    window.addEventListener('pagehide', close);
    return () => {
      window.removeEventListener('pagehide', close);
      close();
    };
  }, []);

  return {
    win,
    open,
    blocked,
    showNotes: () => setBlocked('notes'),
    dismiss: () => setBlocked(null),
  };
}
