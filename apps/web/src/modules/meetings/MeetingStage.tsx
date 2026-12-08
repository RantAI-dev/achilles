import React from 'react';
import { MonitorUp, Users } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile, WorkspaceAsset } from '../../types/achilles';
import { MeetingWaitingView } from './MeetingWaitingView';
import { ParticipantTile } from './ParticipantTile';
import { formatMeetingStatusLabel } from './state/statusLabel';
import type { MeetingSessionState } from './state/useMeetingSession';

interface MeetingStageProps {
  meeting: MeetingDetail;
  sessionState: MeetingSessionState;
  linkedAsset?: WorkspaceAsset;
  canViewLinkedAsset: boolean;
  onOpenAsset: (id: string) => void;
  getUserById: (id: string) => UserProfile;
}

export const MeetingStage: React.FC<MeetingStageProps> = ({
  meeting,
  sessionState,
  linkedAsset,
  canViewLinkedAsset,
  onOpenAsset,
  getUserById,
}) => {
  const { phase, session, snapshot, resetPhase } = sessionState;

  if (
    phase === 'waiting' ||
    phase === 'declined' ||
    phase === 'not_admitted' ||
    phase === 'locked' ||
    phase === 'removed' ||
    phase === 'ended'
  ) {
    return <MeetingWaitingView phase={phase} onBack={resetPhase} />;
  }

  if (phase === 'connected' && snapshot) {
    return (
      <div className="flex-1 flex flex-col gap-3 min-h-0">
        {snapshot.mutedByHost && (
          <div
            role="status"
            className="rounded-md border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-xs font-medium text-amber-200"
          >
            The host muted your microphone
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 flex-1">
          {snapshot.participants.map((p) => {
            const user = getUserById(p.userId);
            const participantReactions = snapshot.reactions.filter(
              (r) => r.identity === p.identity
            );
            return (
              <ParticipantTile
                key={p.identity}
                participant={p}
                user={user}
                session={session}
                reactions={participantReactions}
                isHostParticipant={p.userId === meeting.hostId}
              />
            );
          })}

          {canViewLinkedAsset && linkedAsset && (
            <button
              type="button"
              onClick={() => onOpenAsset(linkedAsset.id)}
              className="rounded-lg border border-white/15 hover:border-primary/70 bg-white/[0.04] hover:bg-white/[0.07] p-4 flex flex-col items-center justify-center text-center transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer"
            >
              <MonitorUp className="h-5 w-5 text-primary mb-2" />
              <p className="text-sm font-semibold text-zinc-200">Co-Viewing Active Doc</p>
              <p className="text-xs text-zinc-400 mt-0.5 line-clamp-1">
                Open {linkedAsset.title} →
              </p>
            </button>
          )}
        </div>
      </div>
    );
  }

  // A meeting whose detail already says ended opens on the ended view, not the pre-join preview.
  if (meeting.status === 'ended') {
    return (
      <MeetingWaitingView
        phase="ended"
        onBack={resetPhase}
        endReasonLabel={formatMeetingStatusLabel(meeting)}
      />
    );
  }

  // Pre-join preview
  const invited = meeting.participants.filter((p) => p.admissionState !== 'rejected');

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 flex-1">
      {invited.map((p) => {
        const user = getUserById(p.userId);
        const badge =
          p.isConnected
            ? 'In room'
            : p.userId === meeting.hostId
              ? 'Host'
              : p.admissionState === 'waiting'
                ? 'In lobby'
                : 'Invited';
        return (
          <div
            key={p.userId}
            className="relative rounded-lg bg-zinc-900/90 border border-white/10 flex flex-col items-center justify-center p-4 min-h-[160px]"
          >
            <UserAvatar user={user} size="lg" />
            <p className="mt-2.5 text-sm font-semibold text-zinc-100">{user.name}</p>
            <p className="text-xs text-zinc-400">{user.role}</p>
            <span className="absolute bottom-2.5 left-2.5 rounded border border-white/10 bg-zinc-950/80 px-2 py-0.5 text-xs text-zinc-300">
              {badge}
            </span>
          </div>
        );
      })}

      {invited.length === 0 && (
        <div className="col-span-full flex flex-col items-center justify-center text-zinc-400 gap-2 py-8">
          <Users className="h-6 w-6" />
          <p className="text-xs">No participants in this room yet.</p>
        </div>
      )}

      {canViewLinkedAsset && linkedAsset && (
        <button
          type="button"
          onClick={() => onOpenAsset(linkedAsset.id)}
          className="rounded-lg border border-white/15 hover:border-primary/70 bg-white/[0.04] hover:bg-white/[0.07] p-4 flex flex-col items-center justify-center text-center transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer"
        >
          <MonitorUp className="h-5 w-5 text-primary mb-2" />
          <p className="text-sm font-semibold text-zinc-200">Co-Viewing Active Doc</p>
          <p className="text-xs text-zinc-400 mt-0.5 line-clamp-1">
            Open {linkedAsset.title} →
          </p>
        </button>
      )}
    </div>
  );
};
