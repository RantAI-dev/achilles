/* Opens the print dialog under the name of the deck, and hears when the print is over. */
import { useEffect, useRef } from 'react';

export function useAfterPrint(printing: boolean, title: string, onOver: () => void): void {
  const over = useRef(onOver);
  useEffect(() => {
    over.current = onOver;
  });

  useEffect(() => {
    if (!printing) return;
    const before = document.title;
    document.title = title;
    const done = () => over.current();
    const media = window.matchMedia('print');
    const changed = (event: { matches: boolean }) => {
      if (!event.matches) done();
    };
    window.addEventListener('afterprint', done);
    media.addEventListener('change', changed);
    // Not at once, so that the dialog is on the screen when the browser stops the page.
    const start = setTimeout(() => {
      window.print();
      // Not every browser says that it is done. The page gets no input while the print dialog is open,
      // so the next sign of the person means that it is closed.
      for (const event of ['pointerdown', 'keydown', 'focus']) window.addEventListener(event, done);
    }, 0);
    return () => {
      clearTimeout(start);
      for (const event of ['afterprint', 'pointerdown', 'keydown', 'focus']) window.removeEventListener(event, done);
      media.removeEventListener('change', changed);
      document.title = before;
    };
  }, [printing]);
}
