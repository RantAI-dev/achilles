import React, { useEffect, useRef, useState } from 'react';
import type { MediaParticipantState, MediaSession } from '../../../api/media/mediaSession';
import { cn } from '../../../lib/cn';
import { fitRect } from './stageLayout';

interface ScreenShareViewProps {
  screen: MediaParticipantState;
  /** The sharer's display name, for the "is presenting" label. */
  sharerName: string;
  session: MediaSession | null;
  /** The area the screen must fit; 0 means not measured yet. */
  width: number;
  height: number;
}

const PRESS =
  'transition-[transform,background-color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100';

/**
 * The shared screen in the main area, at the screen's own ratio (read from the video once its
 * metadata loads, else 16:9) with a label top left (Lark, Meet). The local user never sees their
 * own screen here, which would loop; they get a card with Stop sharing (Zoom, Lark).
 */
export const ScreenShareView: React.FC<ScreenShareViewProps> = ({ screen, sharerName, session, width, height }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [aspect, setAspect] = useState(16 / 9);

  useEffect(() => {
    const el = videoRef.current;
    if (!session || !el || screen.isLocal || !screen.screenSharing) return;
    const detach = session.attach(screen.identity, 'screen_share', el);
    const readRatio = () => {
      if (el.videoWidth > 0 && el.videoHeight > 0) setAspect(el.videoWidth / el.videoHeight);
    };
    el.addEventListener('loadedmetadata', readRatio);
    el.addEventListener('resize', readRatio);
    readRatio();
    return () => {
      el.removeEventListener('loadedmetadata', readRatio);
      el.removeEventListener('resize', readRatio);
      detach();
    };
  }, [session, screen.identity, screen.isLocal, screen.screenSharing]);

  if (screen.isLocal) {
    return (
      <div
        data-slot="screen"
        className="flex h-full w-full flex-col items-center justify-center gap-3 rounded-xl bg-zinc-900 p-6 text-center text-white"
      >
        <p className="text-base font-semibold">You are presenting</p>
        <p className="text-sm text-zinc-400">Everyone in the call can see your screen.</p>
        {screen.screenShareAudioOn && <p className="text-sm text-zinc-300">Sharing with audio</p>}
        <button
          type="button"
          onClick={() => {
            void session?.setScreenShare(false);
          }}
          className={cn(
            'mt-1 inline-flex h-9 items-center rounded-md bg-rose-600 px-4 text-sm font-medium text-white outline-none hover:bg-rose-500 focus-visible:ring-2 focus-visible:ring-ring',
            PRESS
          )}
        >
          Stop sharing
        </button>
      </div>
    );
  }

  const fit = fitRect(width, height, aspect);
  const sized = fit.width > 0;
  return (
    <div data-slot="screen" className="relative h-full w-full overflow-hidden rounded-xl bg-zinc-950">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className={cn(
          'object-contain',
          sized ? 'absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2' : 'absolute inset-0 h-full w-full'
        )}
        style={sized ? { width: fit.width, height: fit.height } : undefined}
      />
      <div className="absolute top-2 left-2 z-10 rounded-md bg-black/60 px-2 py-1 text-xs text-white backdrop-blur-sm">
        {sharerName} is presenting
      </div>
    </div>
  );
};
