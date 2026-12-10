import { useEffect, useState } from 'react';
import { SCENES, type Scene } from './homeArt';
import { DEFAULT_LAYOUT, parseLayout, type PlacedWidget } from './homeLayout';

/** The Home background: a drawn scene, the user's own image, or nothing. */
export type HomeArt = Scene | 'custom' | 'off';
const ARTS: readonly HomeArt[] = [...SCENES.map((s) => s.id), 'custom', 'off'];

const layoutKey = (userId: string) => `achilles.home.layout.v1.${userId}`;
const artKey = (userId: string) => `achilles.home.art.v1.${userId}`;
const imageKey = (userId: string) => `achilles.home.image.v1.${userId}`;

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** False when the browser refused (private window, storage full); the choice then lasts this session. */
function write(key: string, value: string | null): boolean {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function readLayout(userId: string): PlacedWidget[] {
  const raw = read(layoutKey(userId));
  if (!raw) return DEFAULT_LAYOUT;
  try {
    return parseLayout(JSON.parse(raw)) ?? DEFAULT_LAYOUT;
  } catch {
    return DEFAULT_LAYOUT;
  }
}

function readArt(userId: string): { art: HomeArt; image: string | null } {
  const image = read(imageKey(userId));
  const art = read(artKey(userId)) as HomeArt | null;
  if (!art || !ARTS.includes(art)) return { art: 'aegean', image };
  // A custom background whose image is gone falls back to the default scene.
  return { art: art === 'custom' && !image ? 'aegean' : art, image };
}

/** One user's Home: the widgets in order with their sizes, and the background. Saved on this device. */
export function useHomePrefs(userId: string) {
  const [layout, setLayoutState] = useState<PlacedWidget[]>(() => readLayout(userId));
  const [artState, setArtState] = useState(() => readArt(userId));
  useEffect(() => {
    setLayoutState(readLayout(userId));
    setArtState(readArt(userId));
  }, [userId]);

  return {
    layout,
    setLayout: (next: PlacedWidget[]) => {
      setLayoutState(next);
      write(layoutKey(userId), JSON.stringify(next));
    },
    art: artState.art,
    image: artState.image,
    setArt: (art: HomeArt) => {
      setArtState((s) => ({ ...s, art }));
      write(artKey(userId), art);
    },
    /**
     * Stores an uploaded background (already shrunk to a data URL) and switches to it. The image is saved
     * first: if the browser refuses, nothing changes (state and storage keep the previous background) and
     * this returns false.
     */
    setImage: (dataUrl: string): boolean => {
      if (!write(imageKey(userId), dataUrl)) return false;
      write(artKey(userId), 'custom');
      setArtState({ art: 'custom', image: dataUrl });
      return true;
    },
  };
}
