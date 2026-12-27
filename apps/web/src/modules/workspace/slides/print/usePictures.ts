/* Whether what a print draws is there: its pictures and its fonts. */
import { useEffect, useRef, useState } from 'react';
import type { Picture } from '../deck';
import type { ImageUrl } from '../stage/pictures';

/** After the last slide is drawn, what has not come is given up. */
const GIVE_UP_MS = 30_000;

export function usePictures(pictures: readonly Picture[], imageUrl: ImageUrl, drawn: boolean) {
  const loads = useRef(new Map<string, 'pending' | 'loaded' | 'failed'>());
  const [, setSettled] = useState(0);
  const [fonts, setFonts] = useState(false);
  const [late, setLate] = useState(false);

  const sources = new Map(pictures.map((picture) => [picture.id, imageUrl(picture)]));
  const urls = [...sources.values()].flatMap((source) => (typeof source === 'string' ? [] : [source.url])).join('\n');

  useEffect(() => {
    for (const url of urls.split('\n')) {
      if (!url || loads.current.has(url)) continue;
      loads.current.set(url, 'pending');
      const settle = (how: 'loaded' | 'failed') => () => {
        loads.current.set(url, how);
        setSettled((count) => count + 1);
      };
      const loading = new Image();
      loading.onload = settle('loaded');
      loading.onerror = settle('failed');
      loading.src = url;
    }
  }, [urls]);

  useEffect(() => {
    if (!drawn) return;
    let gone = false;
    // Lays the text out first, or no font has been asked for yet and the browser is ready at once.
    void document.body.offsetHeight;
    void Promise.resolve(document.fonts?.ready).then(() => {
      if (!gone) setFonts(true);
    });
    const giveUp = setTimeout(() => setLate(true), GIVE_UP_MS);
    return () => {
      gone = true;
      clearTimeout(giveUp);
    };
  }, [drawn]);

  const states = [...sources.values()].map((source) => {
    if (source === 'loading') return 'pending';
    return source === 'failed' ? 'failed' : (loads.current.get(source.url) ?? 'pending');
  });
  return {
    ready: drawn && (late || (fonts && !states.includes('pending'))),
    missing: states.filter((state) => state !== 'loaded').length,
  };
}
