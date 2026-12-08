import React, { useEffect, useMemo } from 'react';
import { Plus, Video } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { achillesConferenceOf, useCalendarEvents } from '../../api/queries/useCalendar';
import {
  useAdmitParticipant,
  useDenyParticipant,
  useEndMeeting,
  useKickParticipant,
  useMeetingDetail,
  useMeetingsList,
  useMuteAllParticipants,
  useMuteParticipant,
  usePatchMeeting,
} from '../../api/queries/useMeetings';
import { Button } from '../../components/ui/button';
import { addDays, getTimezoneIana, getTodayIso } from '../../lib/schedule';
import { startOfDayInstant, toWireInstant } from '../../lib/zonedTime';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { canViewAsset } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import { MeetingControlBar } from './MeetingControlBar';
import { MeetingHeader } from './MeetingHeader';
import { MeetingNotesPanel } from './MeetingNotesPanel';
import { MeetingParticipantsPanel } from './MeetingParticipantsPanel';
import { MeetingStage } from './MeetingStage';
import { NewMeetingDialog } from './NewMeetingDialog';
import { useMeetingNotes } from './state/meetingNotes';
import { setCreateDialogOpen, useMeetingsNav } from './state/meetingsNav';
import { useMeetingSession } from './state/useMeetingSession';

export const MeetingsModule: React.FC = () => {
  const {
    currentUser,
    assets,
    spaces,
    teams,
    getUserById,
    openWorkspaceAsset,
    showToast,
  } = useAchilles();
  const { canAccess } = useAccess();
  const primaryIanaTz = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const agendaWindow = useMemo(() => {
    const today = getTodayIso();
    const fromAt = toWireInstant(startOfDayInstant(addDays(today, -7), primaryIanaTz) ?? new Date());
    const toAt = toWireInstant(startOfDayInstant(addDays(today, 30), primaryIanaTz) ?? new Date());
    return { fromAt, toAt };
  }, [primaryIanaTz]);
  const { data: calEvents = [] } = useCalendarEvents(agendaWindow);
  const { activeMeetingId, createDialogOpen } = useMeetingsNav();
  const isGuest = currentUser.orgRole === 'guest';
  const canCreate = !isGuest && canAccess('meetings');

  const { data: meetings = [] } = useMeetingsList({ enabled: canAccess('meetings') });
  const resolvedId =
    meetings.find((m) => m.id === activeMeetingId)?.id ?? meetings[0]?.id ?? null;

  // Poll detail on a 3s/5s cadence depending on waiting state or host lobby/live state.
  // First fetch without polling; once detail + session state are known, pollMs adjusts.
  const { data: initialDetail } = useMeetingDetail(resolvedId);
  const sessionState = useMeetingSession(initialDetail, currentUser.id);

  const isHost = Boolean(
    initialDetail &&
      canAccess('meetings.host') &&
      initialDetail.hostId === currentUser.id
  );

  let pollMs: number | false = false;
  if (sessionState.phase === 'waiting') {
    pollMs = 3000;
  } else if (isHost && initialDetail && initialDetail.status !== 'ended') {
    if (initialDetail.isLobbyEnabled) {
      pollMs = 3000;
    } else if (initialDetail.status === 'live') {
      pollMs = 5000;
    }
  }

  const { data: meeting = initialDetail } = useMeetingDetail(resolvedId, { pollMs });
  const notes = useMeetingNotes(meeting?.id);

  const patchMeeting = usePatchMeeting();
  const admitParticipant = useAdmitParticipant();
  const denyParticipant = useDenyParticipant();
  const kickParticipant = useKickParticipant();
  const muteParticipant = useMuteParticipant();
  const muteAllParticipants = useMuteAllParticipants();
  const endMeeting = useEndMeeting();

  useEffect(() => {
    if (sessionState.errorMessage) {
      showToast('Meeting error', sessionState.errorMessage, 'info');
    }
  }, [sessionState.errorMessage, showToast]);

  const runHostAction = async (fn: () => Promise<unknown>, fallbackMessage: string) => {
    try {
      await fn();
    } catch {
      showToast('Action failed', fallbackMessage, 'info');
    }
  };

  if (!meeting) {
    return (
      <div className="h-full flex flex-col items-center justify-center bg-muted/25 p-6 text-center gap-3">
        <div className="h-11 w-11 rounded-xl border border-border bg-card flex items-center justify-center text-muted-foreground">
          <Video className="h-5 w-5" />
        </div>
        <div className="space-y-1 max-w-sm">
          <p className="text-sm font-medium text-foreground">
            No active, upcoming, or recorded meetings for {currentUser.name}.
          </p>
          <p className="text-xs text-muted-foreground">
            {isGuest
              ? 'Meetings you are invited to will appear here.'
              : 'Start an instant video room or schedule an upcoming team sync.'}
          </p>
        </div>
        {canCreate && (
          <Button variant="default" size="md" onClick={() => setCreateDialogOpen(true)}>
            <Plus className="h-4 w-4" />
            <span>New Meeting</span>
          </Button>
        )}
        <NewMeetingDialog
          open={createDialogOpen && canCreate}
          onOpenChange={setCreateDialogOpen}
        />
      </div>
    );
  }

  const eventAgendaId = calEvents.find(
    (ev) => achillesConferenceOf(ev.conference)?.meetingId === meeting.id && ev.agendaDocId
  )?.agendaDocId;
  const linkedAssetId = eventAgendaId ?? notes?.linkedAssetId;
  const linkedAsset = linkedAssetId ? assets.find((a) => a.id === linkedAssetId) : undefined;
  const canViewLinkedAsset = Boolean(
    linkedAsset && canViewAsset(currentUser, linkedAsset, spaces, teams)
  );

  const isHostBusy =
    patchMeeting.isPending ||
    admitParticipant.isPending ||
    denyParticipant.isPending ||
    kickParticipant.isPending ||
    muteParticipant.isPending ||
    muteAllParticipants.isPending ||
    endMeeting.isPending;

  return (
    <div className="h-full flex flex-col bg-muted/25 overflow-hidden">
      <MeetingHeader
        meeting={meeting}
        isHost={isHost}
        canCreate={canCreate}
        isPatchPending={patchMeeting.isPending}
        onNewMeeting={() => setCreateDialogOpen(true)}
        onToggleLock={() =>
          void runHostAction(
            () => patchMeeting.mutateAsync({ id: meeting.id, patch: { isLocked: !meeting.isLocked } }),
            'Could not update the meeting lock setting.'
          )
        }
        onToggleLobby={() =>
          void runHostAction(
            () =>
              patchMeeting.mutateAsync({
                id: meeting.id,
                patch: { isLobbyEnabled: !meeting.isLobbyEnabled },
              }),
            'Could not update the lobby setting.'
          )
        }
      />

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
        <div className="flex-1 flex flex-col min-w-0 p-5 pb-24 overflow-y-auto">
          <div className="flex-1 min-h-[300px] rounded-lg bg-zinc-950 border border-border p-4 flex flex-col justify-between">
            <MeetingStage
              meeting={meeting}
              sessionState={sessionState}
              linkedAsset={linkedAsset}
              canViewLinkedAsset={canViewLinkedAsset}
              onOpenAsset={openWorkspaceAsset}
              getUserById={getUserById}
            />
            <MeetingControlBar meeting={meeting} sessionState={sessionState} />
          </div>
        </div>

        <div className="w-full lg:w-[410px] shrink-0 border-t lg:border-t-0 lg:border-l border-border bg-card flex flex-col min-h-0 overflow-hidden">
          <div className="p-4 border-b border-border overflow-y-auto max-h-[50%]">
            <MeetingParticipantsPanel
              meeting={meeting}
              isHost={isHost}
              isBusy={isHostBusy}
              getUserById={getUserById}
              onAdmit={(userId) =>
                void runHostAction(
                  () => admitParticipant.mutateAsync({ id: meeting.id, userId }),
                  'Could not admit this participant.'
                )
              }
              onDeny={(userId) =>
                void runHostAction(
                  () => denyParticipant.mutateAsync({ id: meeting.id, userId }),
                  'Could not deny this participant.'
                )
              }
              onMute={(userId) =>
                void runHostAction(
                  () => muteParticipant.mutateAsync({ id: meeting.id, userId }),
                  'Could not mute this participant.'
                )
              }
              onRemove={(userId) =>
                void runHostAction(
                  () => kickParticipant.mutateAsync({ id: meeting.id, userId }),
                  'Could not remove this participant.'
                )
              }
              onMuteAll={() =>
                void runHostAction(
                  () => muteAllParticipants.mutateAsync(meeting.id),
                  'Could not mute everyone.'
                )
              }
              onEndForAll={() =>
                void runHostAction(
                  () => endMeeting.mutateAsync(meeting.id),
                  'Could not end this meeting.'
                )
              }
            />
          </div>

          {notes && (
            <MeetingNotesPanel
              meetingId={meeting.id}
              meetingTitle={meeting.title}
              isIdle={meeting.status === 'idle'}
              notes={notes}
              isGuest={isGuest}
              getUserById={getUserById}
            />
          )}
        </div>
      </div>

      <NewMeetingDialog
        open={createDialogOpen && canCreate}
        onOpenChange={setCreateDialogOpen}
      />
    </div>
  );
};
