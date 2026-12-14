import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Maximize, MessageSquare, Minimize, Minimize2, MonitorUp } from 'lucide-react';
import type { MediaSessionSnapshot } from '../../api/media/mediaSession';
import type { UserProfile } from '../../types/achilles';
import { cn } from '../../lib/cn';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { useAccess } from '../../api/AccessProvider';
import { PortalContainerContext } from '../../components/ui/portalContainer';
import { MeetingBarMore } from '../meetings/MeetingBarMore';
import { StageView } from '../meetings/stage/StageView';
import { ControlButton } from '../meetings/stage/controls/ControlButton';
import { LayoutMenu } from '../meetings/stage/controls/LayoutMenu';
import { ReactionPicker } from '../meetings/stage/controls/ReactionPicker';
import type { StageViewState } from '../meetings/stage/stageLayout';
import { useFullscreen } from '../meetings/stage/useFullscreen';
import { useIdleControls } from '../meetings/stage/useIdleControls';
import { usePictureInPicture } from '../meetings/stage/usePictureInPicture';
import { CallDeviceButtons, CallHangUp, type CallBarState } from './CallControls';

export interface CallFullViewProps {
  title: string;
  /** The call timer, already formatted. */
  elapsed: string;
  snapshot: MediaSessionSnapshot;
  userOf: (userId: string) => UserProfile;
  stage: StageViewState;
  onStageChange: (next: StageViewState) => void;
  bar: CallBarState;
  onMinimize: () => void;
  /** Opens Chat on the call's conversation. Absent hides the button (no Chat access, or the conversation is not in the list). */
  onOpenChat?: () => void;
  /** `host` fills the module area; `body` fills the window (narrow screens, or no module area). */
  placement: 'host' | 'body';
  /** An incoming or waiting ring. A new ring leaves browser fullscreen so the ring card shows. */
  ringing: boolean;
}

/**
 * The expanded call view: the stage fills the module area (or the window), with the title and
 * the timer as an overlay at the top and the bar at the bottom. Both fade after a few idle
 * seconds. Browser fullscreen covers this whole element, so its menus portal inside it.
 */
export const CallFullView: React.FC<CallFullViewProps> = ({
  title,
  elapsed,
  snapshot,
  userOf,
  stage,
  onStageChange,
  bar,
  onMinimize,
  onOpenChat,
  placement,
  ringing,
}) => {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const setRootElement = useCallback((element: HTMLElement | null) => {
    rootRef.current = element;
    setRoot(element);
  }, []);
  const fullscreen = useFullscreen(rootRef);
  const pip = usePictureInPicture(rootRef, true);
  const visible = useIdleControls(rootRef, { enabled: true });
  // Below 640 px the bar is one row: mic, camera, More and Hang up. Share, react and layout go in More.
  const wideViewport = useMediaQuery('(min-width: 640px)');

  const wasRinging = useRef(ringing);
  const { isFullscreen, exit } = fullscreen;
  useEffect(() => {
    const newRing = ringing && !wasRinging.current;
    wasRinging.current = ringing;
    if (newRing && isFullscreen) void exit();
  }, [ringing, isFullscreen, exit]);

  const { canAccess } = useAccess();
  const clearCopilot = placement === 'host' || canAccess('copilot');

  const fade = cn('transition-opacity duration-200 motion-reduce:transition-none', visible ? 'opacity-100' : 'pointer-events-none opacity-0');

  // The call becomes the floating window first, so the media (held above this view) never drops.
  const openChat = () => {
    void fullscreen.exit();
    onMinimize();
    onOpenChat?.();
  };

  return (
    <PortalContainerContext.Provider value={root}>
      <section
        ref={setRootElement}
        aria-label="Call"
        className={cn(
          'flex flex-col overflow-hidden bg-zinc-950 text-white',
          placement === 'host' ? 'pointer-events-auto absolute inset-0' : 'fixed inset-0 z-40'
        )}
      >
        {/* The stage stops above the bar (Google Meet), so the self view never covers Hang up. */}
        {/* The Copilot pill floats at the bottom edge (z-50, above this view), so the bar sits above it. */}
        <div className={cn('absolute inset-x-0 top-14', clearCopilot ? 'bottom-34' : 'bottom-20')}>
          <StageView
            snapshot={snapshot}
            session={bar.media}
            userOf={userOf}
            view={stage}
            onViewChange={onStageChange}
          />
        </div>

        <header
          data-controls
          className={cn('absolute inset-x-0 top-0 z-10 flex items-center gap-3 bg-gradient-to-b from-black/70 to-transparent px-4 pb-8 pt-3', fade)}
        >
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{title}</p>
            <p className="tabular-nums text-xs text-zinc-300">{elapsed}</p>
          </div>
          {fullscreen.supported && (
            <ControlButton
              icon={fullscreen.isFullscreen ? Minimize : Maximize}
              aria-label={fullscreen.isFullscreen ? 'Exit full screen' : 'Enter full screen'}
              onClick={() => void fullscreen.toggle()}
            />
          )}
          {onOpenChat && (
            <ControlButton icon={MessageSquare} aria-label="Open chat" onClick={openChat} />
          )}
          <ControlButton icon={Minimize2} aria-label="Minimize call" onClick={onMinimize} />
        </header>

        <footer
          data-controls
          className={cn(
            '@container absolute inset-x-0 bottom-0 z-10 flex items-center justify-center gap-2 bg-gradient-to-t from-black/70 to-transparent px-3 pb-3 pt-8',
            wideViewport ? 'flex-wrap' : 'flex-nowrap',
            clearCopilot && 'pb-17',
            fade
          )}
        >
          {bar.notice && (
            <p
              role="status"
              className={cn(
                'text-center text-xs text-zinc-200',
                // On a phone the one-row bar cannot hold a full-width line, so the notice floats above it.
                wideViewport ? 'w-full' : 'absolute inset-x-3 bottom-full mb-2'
              )}
            >
              {bar.notice}
            </p>
          )}
          <CallDeviceButtons bar={bar} />
          {wideViewport ? (
            <>
              <ControlButton
                icon={MonitorUp}
                label="Share"
                aria-label={bar.sharing ? 'Stop sharing' : 'Share screen'}
                active={bar.sharing}
                onClick={bar.onToggleShare}
              />
              <ReactionPicker onReact={bar.onReact} />
              <LayoutMenu
                view={stage}
                onViewChange={onStageChange}
                onPictureInPicture={pip.supported ? () => void pip.enter() : undefined}
              />
            </>
          ) : (
            <MeetingBarMore
              onShare={bar.onToggleShare}
              sharing={bar.sharing}
              onReact={bar.onReact}
              view={stage}
              onViewChange={onStageChange}
              onPictureInPicture={pip.supported ? () => void pip.enter() : undefined}
            />
          )}
          <CallHangUp onHangUp={bar.onHangUp} />
        </footer>
      </section>
    </PortalContainerContext.Provider>
  );
};
