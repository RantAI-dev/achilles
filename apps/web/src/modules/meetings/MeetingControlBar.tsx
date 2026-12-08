import React, { useState } from 'react';
import {
  Hand,
  LogIn,
  LogOut,
  Mic,
  MicOff,
  MonitorOff,
  MonitorUp,
  Smile,
  Users,
  Video,
  VideoOff,
} from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { MEETING_REACTIONS, type MeetingReaction } from '../../api/media/mediaSession';
import { Button } from '../../components/ui/button';
import { useAchilles } from '../../store/AchillesContext';
import type { MeetingSessionState } from './state/useMeetingSession';

interface MeetingControlBarProps {
  meeting: MeetingDetail;
  sessionState: MeetingSessionState;
}

export const MeetingControlBar: React.FC<MeetingControlBarProps> = ({
  meeting,
  sessionState,
}) => {
  const { phase, session, snapshot, join, leave } = sessionState;
  const { showToast } = useAchilles();
  const [preMicOn, setPreMicOn] = useState(true);
  const [preCamOn, setPreCamOn] = useState(true);
  const [reactMenuOpen, setReactMenuOpen] = useState(false);

  // Media toggles can fail (a cancelled screen picker rejects in Door 2). The button state comes
  // from the session snapshot, so a failure leaves it truthful; the toast is plain text, never
  // the error.
  const notifyMediaFailure = (message: string) => {
    showToast(message, undefined, 'info');
  };

  const localParticipant = snapshot?.participants.find((p) => p.isLocal);
  const isConnected = phase === 'connected' && Boolean(session);
  const micOn = isConnected ? (localParticipant?.micOn ?? false) : preMicOn;
  const cameraOn = isConnected ? (localParticipant?.cameraOn ?? false) : preCamOn;
  const screenSharing = localParticipant?.screenSharing ?? false;
  const handRaised = localParticipant?.handRaised ?? false;

  const participantCount = isConnected
    ? (snapshot?.participants.length ?? 0)
    : meeting.participants.filter((p) => p.admissionState !== 'rejected').length;

  const handleToggleMic = async () => {
    if (isConnected && session) {
      try {
        await session.setMicrophone(!micOn);
      } catch {
        notifyMediaFailure('Could not update your microphone');
      }
    } else {
      setPreMicOn((v) => !v);
    }
  };

  const handleToggleCam = async () => {
    if (isConnected && session) {
      try {
        await session.setCamera(!cameraOn);
      } catch {
        notifyMediaFailure('Could not update your camera');
      }
    } else {
      setPreCamOn((v) => !v);
    }
  };

  const handleToggleScreen = async () => {
    if (!session) return;
    try {
      await session.setScreenShare(!screenSharing);
    } catch {
      notifyMediaFailure('Could not share your screen');
    }
  };

  const handleToggleHand = async () => {
    if (!session) return;
    try {
      await session.setHandRaised(!handRaised);
    } catch {
      notifyMediaFailure('Could not update your hand');
    }
  };

  const handleReact = async (reaction: MeetingReaction) => {
    setReactMenuOpen(false);
    if (!session) return;
    try {
      await session.sendReaction(reaction);
    } catch {
      notifyMediaFailure('Could not send your reaction');
    }
  };

  return (
    <div className="mt-4 pt-3 border-t border-white/10 flex items-center justify-between flex-wrap gap-2 relative">
      <div className="flex items-center gap-2 text-xs text-zinc-400 tabular-nums">
        <Users className="h-4 w-4" />
        <span>{participantCount} participants</span>
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        {meeting.status !== 'ended' && (
          <>
            <Button
              type="button"
              variant={micOn ? 'secondary' : 'destructive'}
              size="md"
              aria-label={micOn ? 'Turn off microphone' : 'Turn on microphone'}
              onClick={() => void handleToggleMic()}
              className={
                micOn ? 'bg-zinc-800 text-zinc-100 hover:bg-zinc-700 border border-white/10' : ''
              }
            >
              {micOn ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
              <span>{micOn ? 'Mic On' : 'Muted'}</span>
            </Button>

            <Button
              type="button"
              variant={cameraOn ? 'secondary' : 'destructive'}
              size="md"
              aria-label={cameraOn ? 'Turn off camera' : 'Turn on camera'}
              onClick={() => void handleToggleCam()}
              className={
                cameraOn ? 'bg-zinc-800 text-zinc-100 hover:bg-zinc-700 border border-white/10' : ''
              }
            >
              {cameraOn ? <Video className="h-4 w-4" /> : <VideoOff className="h-4 w-4" />}
              <span>{cameraOn ? 'Cam On' : 'Cam Off'}</span>
            </Button>
          </>
        )}

        {isConnected && (
          <>
            <Button
              type="button"
              variant={screenSharing ? 'default' : 'secondary'}
              size="md"
              aria-label={screenSharing ? 'Stop sharing' : 'Share screen'}
              onClick={() => void handleToggleScreen()}
              className={
                screenSharing
                  ? ''
                  : 'bg-zinc-800 text-zinc-100 hover:bg-zinc-700 border border-white/10'
              }
            >
              {screenSharing ? (
                <MonitorOff className="h-4 w-4" />
              ) : (
                <MonitorUp className="h-4 w-4" />
              )}
              <span>{screenSharing ? 'Stop sharing' : 'Share screen'}</span>
            </Button>

            <Button
              type="button"
              variant={handRaised ? 'default' : 'secondary'}
              size="md"
              aria-label={handRaised ? 'Lower hand' : 'Raise hand'}
              onClick={() => void handleToggleHand()}
              className={
                handRaised
                  ? ''
                  : 'bg-zinc-800 text-zinc-100 hover:bg-zinc-700 border border-white/10'
              }
            >
              <Hand className="h-4 w-4" />
              <span>{handRaised ? 'Lower hand' : 'Raise hand'}</span>
            </Button>

            {/* Above the stage tiles (badges at z-10) while the menu is open. */}
            <div className="relative z-40">
              <Button
                type="button"
                variant="secondary"
                size="md"
                aria-label="React"
                aria-expanded={reactMenuOpen}
                onClick={() => setReactMenuOpen((open) => !open)}
                className="bg-zinc-800 text-zinc-100 hover:bg-zinc-700 border border-white/10"
              >
                <Smile className="h-4 w-4" />
                <span>React</span>
              </Button>
              {reactMenuOpen && (
                <div
                  role="menu"
                  aria-label="Reactions"
                  className="absolute bottom-full right-0 mb-2 flex items-center gap-1 rounded-lg border border-white/15 bg-zinc-900 p-1.5 shadow-lg z-50"
                >
                  {MEETING_REACTIONS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      role="menuitem"
                      aria-label={emoji}
                      onClick={() => void handleReact(emoji)}
                      className="h-8 w-8 rounded-md flex items-center justify-center text-base hover:bg-zinc-800 cursor-pointer"
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <Button
              type="button"
              variant="destructive"
              size="md"
              aria-label="Leave meeting"
              onClick={() => void leave()}
            >
              <LogOut className="h-4 w-4" />
              <span>Leave meeting</span>
            </Button>
          </>
        )}

        {!isConnected && phase !== 'waiting' && meeting.status !== 'ended' && (
          <Button
            type="button"
            variant="default"
            size="md"
            disabled={phase === 'joining'}
            aria-label="Join meeting"
            onClick={() => void join({ micOn: preMicOn, cameraOn: preCamOn })}
          >
            <LogIn className="h-4 w-4" />
            <span>{phase === 'joining' ? 'Joining...' : 'Join meeting'}</span>
          </Button>
        )}
      </div>
    </div>
  );
};
