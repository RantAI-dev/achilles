import React, { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { MediaSession, MediaTrackSource } from '../../../api/media/mediaSession';

/**
 * Plays every remote microphone and every remote shared-screen sound, each in its own element,
 * so shared sound plays even while that person's microphone is off, and muting a microphone
 * never touches it. The local user's own tracks never play here. The owner of the session
 * renders it once, outside StageView and any portal, so audio does not remount or play twice
 * when the layout or the mode changes. Meetings and calls both render it.
 */
export const StageAudio: React.FC<{ session: MediaSession | null }> = ({ session }) => {
  const subscribe = useCallback((listener: () => void) => (session ? session.subscribe(listener) : () => {}), [session]);
  const getSnapshot = useCallback(() => session?.getSnapshot() ?? null, [session]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  if (!session || !snapshot) return null;
  return (
    <>
      {snapshot.participants
        .filter((p) => !p.isLocal)
        .map((p) => (
          <React.Fragment key={p.identity}>
            {p.micOn && <RemoteAudio identity={p.identity} source="microphone" session={session} />}
            {p.screenShareAudioOn && (
              <RemoteAudio identity={p.identity} source="screen_share_audio" session={session} />
            )}
          </React.Fragment>
        ))}
    </>
  );
};

const RemoteAudio: React.FC<{ identity: string; source: MediaTrackSource; session: MediaSession }> = ({
  identity,
  source,
  session,
}) => {
  const ref = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return session.attach(identity, source, el);
  }, [identity, session, source]);
  return <audio ref={ref} autoPlay />;
};
