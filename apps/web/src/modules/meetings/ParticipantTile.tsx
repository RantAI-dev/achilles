import React, { useEffect, useRef } from 'react';
import { Hand, MicOff, MonitorUp } from 'lucide-react';
import type {
  MediaParticipantState,
  MediaReactionEvent,
  MediaSession,
} from '../../api/media/mediaSession';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';

interface ParticipantTileProps {
  participant: MediaParticipantState;
  user: UserProfile;
  session: MediaSession | null;
  reactions: MediaReactionEvent[];
  isHostParticipant: boolean;
}

export const ParticipantTile: React.FC<ParticipantTileProps> = ({
  participant,
  user,
  session,
  reactions,
  isHostParticipant,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const screenRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!session || !el || !participant.cameraOn) return;
    return session.attach(participant.identity, 'camera', el);
  }, [session, participant.identity, participant.cameraOn]);

  useEffect(() => {
    const el = screenRef.current;
    if (!session || !el || !participant.screenSharing) return;
    return session.attach(participant.identity, 'screen_share', el);
  }, [session, participant.identity, participant.screenSharing]);

  useEffect(() => {
    const el = audioRef.current;
    if (!session || !el || participant.isLocal || !participant.micOn) return;
    return session.attach(participant.identity, 'microphone', el);
  }, [session, participant.identity, participant.isLocal, participant.micOn]);

  const latestReaction = reactions[reactions.length - 1];

  return (
    <div
      data-participant-id={participant.userId}
      className={`relative rounded-lg bg-zinc-900/90 border flex flex-col items-center justify-center p-4 min-h-[160px] overflow-hidden transition-[border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
        participant.isSpeaking ? 'border-primary ring-1 ring-primary/40' : 'border-white/10'
      }`}
    >
      {participant.cameraOn && (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={participant.isLocal}
          className="absolute inset-0 h-full w-full object-cover opacity-80"
        />
      )}

      {participant.screenSharing && (
        <video
          ref={screenRef}
          autoPlay
          playsInline
          muted
          className="absolute inset-0 h-full w-full object-contain bg-zinc-950/90"
        />
      )}

      {!participant.isLocal && <audio ref={audioRef} autoPlay />}

      {!participant.cameraOn && !participant.screenSharing && (
        <UserAvatar user={user} size="lg" />
      )}

      <div className="relative z-10 mt-2.5 text-center">
        <p className="text-sm font-semibold text-zinc-100">
          {user.name}
          {participant.isLocal ? ' (You)' : ''}
        </p>
        <p className="text-xs text-zinc-400">
          {isHostParticipant ? 'Host' : user.role}
        </p>
      </div>

      {/* Top badges: hand raised & reactions */}
      <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-1.5">
        {participant.handRaised && (
          <span
            aria-label={`${user.name} raised hand`}
            className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 border border-amber-400/40 px-2 py-0.5 text-xs font-medium text-amber-200"
          >
            <Hand className="h-3 w-3" />
            <span>Hand raised</span>
          </span>
        )}
        {latestReaction && (
          <span
            aria-label={`${user.name} reacted ${latestReaction.reaction}`}
            className="inline-flex items-center rounded-full bg-zinc-950/85 border border-white/15 px-2 py-0.5 text-sm"
          >
            {latestReaction.reaction}
          </span>
        )}
      </div>

      {/* Bottom status badges */}
      <div className="absolute bottom-2.5 left-2.5 z-10 flex items-center gap-1.5">
        <span className="rounded border border-white/10 bg-zinc-950/80 px-2 py-0.5 text-xs text-zinc-300">
          {participant.screenSharing
            ? 'Sharing screen'
            : participant.isSpeaking
              ? 'Speaking...'
              : 'Connected'}
        </span>
        {participant.screenSharing && (
          <MonitorUp className="h-3.5 w-3.5 text-primary" />
        )}
        {!participant.micOn && (
          <span
            aria-label={`${user.name} muted`}
            className="inline-flex items-center justify-center rounded border border-rose-500/40 bg-rose-950/80 p-1 text-rose-300"
          >
            <MicOff className="h-3 w-3" />
          </span>
        )}
      </div>
    </div>
  );
};
