import React, { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { MediaSession } from '../../../api/media/mediaSession';

/**
 * Plays every remote microphone. The owner of the session renders it once, outside StageView and
 * any portal, so audio does not remount or play twice when the layout or the mode changes.
 */
export const StageAudio: React.FC<{ session: MediaSession | null }> = ({ session }) => {
  const subscribe = useCallback((listener: () => void) => (session ? session.subscribe(listener) : () => {}), [session]);
  const getSnapshot = useCallback(() => session?.getSnapshot() ?? null, [session]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  if (!session || !snapshot) return null;
  return (
    <>
      {snapshot.participants
        .filter((p) => !p.isLocal && p.micOn)
        .map((p) => (
          <RemoteAudio key={p.identity} identity={p.identity} session={session} />
        ))}
    </>
  );
};

const RemoteAudio: React.FC<{ identity: string; session: MediaSession }> = ({ identity, session }) => {
  const ref = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return session.attach(identity, 'microphone', el);
  }, [identity, session]);
  return <audio ref={ref} autoPlay />;
};
