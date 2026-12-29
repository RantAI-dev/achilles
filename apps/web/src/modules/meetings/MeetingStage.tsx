import React from 'react';
import { FileText, MonitorUp, Users } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { MeetingWaitingView } from './MeetingWaitingView';
import { describeMeeting } from './state/meetingPresentation';
import { formatMeetingStatusLabel } from './state/statusLabel';
import { RecordingIndicator } from './RecordingIndicator';
import type { EffectiveActiveRecording } from './state/recordingState';
import type { MeetingSessionState } from './state/useMeetingSession';
import { StageView } from './stage/StageView';
import type { StageViewState } from './stage/stageLayout';

interface MeetingStageProps {
  meeting: MeetingDetail;
  sessionState: MeetingSessionState;
  linkedAsset?: { id: string; title: string };
  canViewLinkedAsset: boolean;
  onOpenAsset: (id: string) => void;
  getUserById: (id: string) => UserProfile;
  view: StageViewState;
  onViewChange: (next: StageViewState) => void;
  /** The merged recording state; the REC mark shows to everyone while it is active. */
  effectiveRecording?: EffectiveActiveRecording | null;
  /** The Recordings card for ended, expired, and past meetings (non-calls only, built by the page). */
  recordingsSection?: React.ReactNode;
}

function WaitingWithRecordings({
  recordingsSection,
  children,
}: {
  recordingsSection?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="h-full min-h-0 overflow-y-auto p-4">
      <div className="flex min-h-full flex-col">
        {children}
        {recordingsSection && <div className="mx-auto w-full max-w-2xl pb-4">{recordingsSection}</div>}
      </div>
    </div>
  );
}

const CO_VIEW_CLASS =
  'rounded-lg border border-white/15 hover:border-primary/70 bg-white/[0.04] hover:bg-white/[0.07] p-4 flex flex-col items-center justify-center text-center transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer';

function CoViewButton({ asset, onOpen, className }: { asset: { id: string; title: string }; onOpen: (id: string) => void; className?: string }) {
  return (
    <button type="button" onClick={() => onOpen(asset.id)} className={`${CO_VIEW_CLASS} ${className ?? ''}`}>
      <MonitorUp className="h-5 w-5 text-primary mb-2" />
      <p className="text-sm font-semibold text-zinc-200">Co-Viewing Active Doc</p>
      <p className="text-xs text-zinc-400 mt-0.5 line-clamp-1">Open {asset.title} →</p>
    </button>
  );
}

/** The meeting doc during the call: a small pill in the row above the tiles. */
function CoViewPill({ asset, onOpen }: { asset: { id: string; title: string }; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(asset.id)}
      className="inline-flex h-8 max-w-xs items-center gap-2 rounded-full bg-zinc-900/80 max-md:max-w-[11rem] pl-2.5 pr-3 text-[13px] text-zinc-100 backdrop-blur-md transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-zinc-800 active:scale-[0.97] cursor-pointer"
    >
      <FileText aria-hidden className="h-4 w-4 shrink-0 text-zinc-400" />
      <span className="truncate">{asset.title}</span>
    </button>
  );
}

/**
 * The stage area of the meeting page. Connected, it is the StageView (layouts, tiles, screen
 * share). Waiting, declined, locked, removed and ended show their views; before join it shows the
 * invited people as a preview.
 */
export const MeetingStage: React.FC<MeetingStageProps> = ({
  meeting,
  sessionState,
  linkedAsset,
  canViewLinkedAsset,
  onOpenAsset,
  getUserById,
  view,
  onViewChange,
  effectiveRecording,
  recordingsSection,
}) => {
  const { phase, session, snapshot, resetPhase } = sessionState;
  const coViewAsset = canViewLinkedAsset && linkedAsset ? linkedAsset : null;
  const joinRefused = sessionState.joinRefused ?? false;
  const presentation = describeMeeting(meeting, { joinRefused });

  // A connected person keeps the stage whatever the cached status says, even past the limit.
  if (phase === 'connected' && snapshot) {
    const local = snapshot.participants.find((p) => p.isLocal);
    return (
      <div className="relative flex h-full min-h-0 flex-col">
        {snapshot.mutedByHost && (
          <div
            role="status"
            className="absolute left-1/2 top-3 z-20 -translate-x-1/2 whitespace-nowrap rounded-md border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-xs font-medium text-amber-200"
          >
            The host muted your microphone
          </div>
        )}
        {/* REC, your share and the meeting doc get a row of their own above the tiles: over the
            stage they covered the badges tiles keep in their corners (connection, hand raised). */}
        {(effectiveRecording?.isActive || local?.screenSharing || coViewAsset) && (
          <div data-stage-status className="flex shrink-0 items-center gap-2 overflow-hidden bg-zinc-950 px-3 pt-3">
            {effectiveRecording?.isActive && <RecordingIndicator recording={effectiveRecording} />}
            {local?.screenSharing && (
              <span className="shrink-0 rounded-md bg-rose-600 px-2.5 py-1 text-xs font-medium text-white">
                Sharing screen
              </span>
            )}
            {coViewAsset && (
              <div data-meeting-doc className="min-w-0">
                <CoViewPill asset={coViewAsset} onOpen={onOpenAsset} />
              </div>
            )}
          </div>
        )}
        <div className="min-h-0 flex-1">
          <StageView
            snapshot={snapshot}
            session={session}
            userOf={getUserById}
            view={view}
            onViewChange={onViewChange}
            hostUserId={meeting.hostId}
          />
        </div>
      </div>
    );
  }

  if (phase === 'removed' || phase === 'declined' || phase === 'not_admitted') {
    return (
      <div className="h-full min-h-0 overflow-y-auto p-4">
        <MeetingWaitingView phase={phase} onBack={resetPhase} />
      </div>
    );
  }

  // Expired wins over idle, joining, waiting and locked; a refused join lands here too. The ended
  // phase from a closed room keeps its own view first, and its Back button leads here.
  if (presentation.closed === 'expired' && phase !== 'ended') {
    return (
      <WaitingWithRecordings recordingsSection={recordingsSection}>
        <MeetingWaitingView phase="expired" onBack={resetPhase} />
      </WaitingWithRecordings>
    );
  }

  if (phase === 'waiting' || phase === 'locked' || phase === 'ended') {
    if (phase === 'ended') {
      return (
        <WaitingWithRecordings recordingsSection={recordingsSection}>
          <MeetingWaitingView phase={phase} onBack={resetPhase} />
        </WaitingWithRecordings>
      );
    }
    return (
      <div className="h-full min-h-0 overflow-y-auto p-4">
        <MeetingWaitingView phase={phase} onBack={resetPhase} />
      </div>
    );
  }

  // A refused join on a meeting with no schedule state: the ended view, and no way back to a Join.
  if (joinRefused && presentation.closed === 'ended' && meeting.status === 'idle') {
    return (
      <WaitingWithRecordings recordingsSection={recordingsSection}>
        <MeetingWaitingView phase="ended" onBack={resetPhase} hideBack />
      </WaitingWithRecordings>
    );
  }

  // A meeting whose detail already says ended opens on the ended view, not the pre-join preview.
  if (meeting.status === 'ended') {
    return (
      <WaitingWithRecordings recordingsSection={recordingsSection}>
        <MeetingWaitingView
          phase="ended"
          onBack={resetPhase}
          endReasonLabel={formatMeetingStatusLabel(meeting)}
        />
      </WaitingWithRecordings>
    );
  }

  // Pre-join preview
  const invited = meeting.participants.filter((p) => p.admissionState !== 'rejected');

  return (
    <div className="h-full min-h-0 overflow-y-auto p-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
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

        {coViewAsset && <CoViewButton asset={coViewAsset} onOpen={onOpenAsset} />}
      </div>
      {presentation.label === 'Past' && recordingsSection && (
        <div className="mx-auto mt-4 w-full max-w-2xl">{recordingsSection}</div>
      )}
    </div>
  );
};
