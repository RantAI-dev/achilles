import { useCallback, useEffect, useRef, useState } from 'react';

// Keeps a media element playing from a signed link that expires while the person watches.

const MAX_RENEWALS = 2;
const EXPIRY_SAFETY_MS = 15_000;
/** Chrome pauses an element that fails, at once; its pause event may come much later on a busy page. */
const ERROR_PAUSE_MS = 100;

export interface MediaSource {
  src: string;
  expiresAtMs: number;
  revoke: () => void;
}

export type MediaFailure =
  | { reason: 'load'; error: unknown }
  | { reason: 'renew'; error: unknown; hasLoaded: boolean }
  | { reason: 'exhausted'; hasLoaded: boolean };

export interface MediaRenewalOptions {
  /** Which media this is; null plays nothing. A change drops everything held for the previous one. */
  mediaKey: string | null;
  /** Fetches a new link. */
  renew: (signal: AbortSignal) => Promise<MediaSource>;
  /** The first link, when it may come from somewhere cheaper than `renew`, such as a cache. */
  load?: (signal: AbortSignal) => Promise<MediaSource>;
  onFailure: (failure: MediaFailure) => void;
  /** An earlier failure no longer holds. */
  onRecovered: () => void;
  /** Renewals to try for media that never showed its metadata; such a file may simply be broken. */
  renewalsBeforeFirstLoad?: number;
}

interface Place {
  currentTime: number;
  playbackRate: number;
  paused: boolean;
}

export function parseExpiryMs(expiresAt: string): number {
  const ms = Date.parse(expiresAt);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

function readPlace(element: HTMLMediaElement | null, pausedByError: boolean): Place | null {
  return element
    ? {
        currentTime: element.currentTime || 0,
        playbackRate: element.playbackRate || 1,
        paused: element.paused && !pausedByError,
      }
    : null;
}

function restorePlace(element: HTMLMediaElement, place: Place): void {
  try {
    element.currentTime = place.currentTime;
  } catch {
    // A viewer past the end of a shorter fresh file simply restarts from the element's own time.
  }
  try {
    element.playbackRate = place.playbackRate;
  } catch {
    // Rate restore is best-effort; playback itself continues at the default rate.
  }
  if (!place.paused && typeof element.play === 'function') {
    try {
      void element.play().catch(() => {});
    } catch {
      // Autoplay refusals leave the media paused with its position restored.
    }
  }
}

/**
 * Owns the source of one `<video>` or `<audio>`. An error or a seek past the expiry renews the link,
 * at most twice in a row, and puts back the position, rate and paused state. Spread `mediaProps` on
 * the element and keep it mounted, so that volume, fullscreen and picture-in-picture survive.
 */
export function useMediaRenewal(options: MediaRenewalOptions) {
  const { mediaKey } = options;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const keyRef = useRef(mediaKey);
  keyRef.current = mediaKey;
  // The key travels with the src, so one file's link is never rendered for another.
  const [source, setSource] = useState<{ key: string; src: string } | null>(null);

  const elementRef = useRef<HTMLMediaElement | null>(null);
  const renewalCountRef = useRef(0);
  const renewingRef = useRef<AbortController | null>(null);
  const placeRef = useRef<Place | null>(null);
  // From a swap until the new metadata the element is back at zero, so placeRef is the only record.
  const swappedRef = useRef(false);
  const hasLoadedRef = useRef(false);
  const expiresAtMsRef = useRef(Number.POSITIVE_INFINITY);
  const releaseRef = useRef<(() => void) | null>(null);
  const oldReleasesRef = useRef<(() => void)[]>([]);
  const playingRef = useRef(false);
  const pausedByErrorRef = useRef(false);
  // The next pause event is the browser's own, not the viewer's.
  const isBrowserPauseDueRef = useRef(false);
  // From a new link until the element loads it, an error still belongs to the old one.
  const switchingRef = useRef(false);

  const adopt = useCallback((key: string, next: MediaSource) => {
    if (releaseRef.current) oldReleasesRef.current.push(releaseRef.current);
    releaseRef.current = next.revoke;
    expiresAtMsRef.current = next.expiresAtMs;
    switchingRef.current = true;
    setSource({ key, src: next.src });
  }, []);

  useEffect(() => {
    if (mediaKey === null) return;
    renewalCountRef.current = 0;
    placeRef.current = null;
    swappedRef.current = false;
    hasLoadedRef.current = false;
    playingRef.current = false;
    pausedByErrorRef.current = false;
    isBrowserPauseDueRef.current = false;
    expiresAtMsRef.current = Number.POSITIVE_INFINITY;
    optionsRef.current.onRecovered();
    const controller = new AbortController();
    const load = optionsRef.current.load ?? optionsRef.current.renew;
    load(controller.signal).then(
      (next) => {
        if (controller.signal.aborted) next.revoke();
        else adopt(mediaKey, next);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) optionsRef.current.onFailure({ reason: 'load', error });
      }
    );
    return () => {
      controller.abort();
      renewingRef.current?.abort();
      renewingRef.current = null;
      oldReleasesRef.current.splice(0).forEach((release) => release());
      releaseRef.current?.();
      releaseRef.current = null;
      setSource(null);
    };
  }, [mediaKey, adopt]);

  // Runs after React commits a new src: reload the element, then release the previous URL.
  // Doing either earlier would still hit the old src in the DOM. A new state object also covers
  // a renewed URL that is identical to the previous one.
  useEffect(() => {
    if (!source) return;
    try {
      elementRef.current?.load();
    } catch {
      // Loading is best-effort here; the new src still applies on the next play.
    }
    switchingRef.current = false;
    oldReleasesRef.current.splice(0).forEach((release) => release());
  }, [source]);

  const renewalLimit = () =>
    hasLoadedRef.current ? MAX_RENEWALS : (optionsRef.current.renewalsBeforeFirstLoad ?? MAX_RENEWALS);

  const renewLink = useCallback(async () => {
    const key = keyRef.current;
    if (key === null || renewingRef.current) return;
    if (renewalCountRef.current >= renewalLimit()) {
      optionsRef.current.onFailure({ reason: 'exhausted', hasLoaded: hasLoadedRef.current });
      return;
    }
    renewalCountRef.current += 1;
    const controller = new AbortController();
    renewingRef.current = controller;
    if (!swappedRef.current) placeRef.current = readPlace(elementRef.current, pausedByErrorRef.current);
    try {
      const next = await optionsRef.current.renew(controller.signal);
      if (controller.signal.aborted || keyRef.current !== key) {
        next.revoke();
        return;
      }
      // The viewer may have paused or changed the speed during the fetch, also on an element in
      // error. Its position is not trusted then: `onSeeking` keeps the one sought.
      const element = elementRef.current;
      const now = readPlace(element, pausedByErrorRef.current);
      if (!swappedRef.current && now) {
        const held = element?.error ? placeRef.current : null;
        placeRef.current = held ? { ...now, currentTime: held.currentTime } : now;
      }
      swappedRef.current = true;
      optionsRef.current.onRecovered();
      adopt(key, next);
    } catch (error) {
      if (!controller.signal.aborted && keyRef.current === key) {
        optionsRef.current.onFailure({ reason: 'renew', error, hasLoaded: hasLoadedRef.current });
      }
    } finally {
      if (renewingRef.current === controller) renewingRef.current = null;
    }
  }, [adopt]);

  const ref = useCallback((element: HTMLMediaElement | null) => {
    elementRef.current = element;
  }, []);

  const onPlay = () => {
    playingRef.current = true;
    pausedByErrorRef.current = false;
    isBrowserPauseDueRef.current = false;
  };

  const onPause = () => {
    playingRef.current = false;
    if (isBrowserPauseDueRef.current) isBrowserPauseDueRef.current = false;
    else pausedByErrorRef.current = false;
  };

  const onError = () => {
    if (switchingRef.current) return;
    if (playingRef.current) {
      pausedByErrorRef.current = true;
      isBrowserPauseDueRef.current = true;
      // A browser that plays on from its buffer sends no pause of its own.
      setTimeout(() => {
        if (elementRef.current?.paused === false) isBrowserPauseDueRef.current = false;
      }, ERROR_PAUSE_MS);
    }
    if (!renewingRef.current) void renewLink();
  };

  const onSeeking = () => {
    if (keyRef.current === null) return;
    if (renewingRef.current) {
      const element = elementRef.current;
      if (!swappedRef.current && placeRef.current && element) placeRef.current.currentTime = element.currentTime;
      return;
    }
    if (Date.now() < expiresAtMsRef.current - EXPIRY_SAFETY_MS) return;
    if (renewalCountRef.current >= renewalLimit()) return;
    void renewLink();
  };

  const onLoadedMetadata = () => {
    hasLoadedRef.current = true;
    if (!swappedRef.current) return;
    swappedRef.current = false;
    playingRef.current = false;
    pausedByErrorRef.current = false;
    isBrowserPauseDueRef.current = false;
    const place = placeRef.current;
    placeRef.current = null;
    const element = elementRef.current;
    if (!place || !element) return;
    // A seek made before the metadata fires no event; the element carries it out by itself now.
    restorePlace(element, element.seeking ? { ...place, currentTime: element.currentTime } : place);
  };

  const onPlaying = () => {
    if (expiresAtMsRef.current > Date.now() + EXPIRY_SAFETY_MS) renewalCountRef.current = 0;
    optionsRef.current.onRecovered();
  };

  const tryAgain = () => {
    renewalCountRef.current = 0;
    optionsRef.current.onRecovered();
    void renewLink();
  };

  const src = source && source.key === mediaKey ? source.src : undefined;

  return { src, mediaProps: { ref, src, onPlay, onPause, onError, onSeeking, onLoadedMetadata, onPlaying }, tryAgain };
}
