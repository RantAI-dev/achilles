import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, Video } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useMeetingDetail, useMeetingsList } from '../../api/queries/useMeetings';
import { formatUserFacingError, isRefused } from '../../api/errors';
import { useWorkspaceAsset } from '../../api/queries/useWorkspaceAssets';
import { Button, buttonVariants } from '../../components/ui/button';
import { PortalContainerContext } from '../../components/ui/portalContainer';
import { useIsPhone } from '../../lib/phone';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { useAchilles } from '../../store/AchillesContext';
import { MeetingControlBar } from './MeetingControlBar';
import { MeetingHeader } from './MeetingHeader';
import { HostMenu, showsHostMenu } from './HostMenu';
import { LobbyPanelButtons, MeetingLobby } from './MeetingLobby';
import { MeetingPastView, RecordingsSection } from './MeetingPastView';
import { MeetingPhoneCallTop } from './MeetingPhoneCallTop';
import { MeetingNotesPanel } from './MeetingNotesPanel';
import { MeetingParticipantsPanel } from './MeetingParticipantsPanel';
import { AddPeopleDialog } from './AddPeopleDialog';
import { MeetingSidePanel, MeetingSidePanelDrawer, defaultMeetingPanel, focusMeetingPanelButton, validMeetingPanel, type MeetingPanel } from './MeetingSidePanel';
import { MeetingChatPanel } from './chat/MeetingChatPanel';
import { MeetingChatPreview } from './chat/MeetingChatPreview';
import { useMeetingChatSeen } from './chat/meetingChatSeen';
import { useMeetingChat } from './chat/useMeetingChat';
import { MeetingRecordingsPanel } from './MeetingRecordingsPanel';
import { MeetingStage } from './MeetingStage';
import { RecordingConsentControls } from './RecordingConsentControls';
import { RecordingConsentDialog } from './RecordingConsentDialog';
import { NewMeetingDialog } from './NewMeetingDialog';
import { useMeetingAgendaDocId, useVisibleMeetingEvent } from './state/meetingAgenda';
import { useMeetingActionFocus } from './state/meetingActionFocus';
import { useMeetingNotes } from './state/meetingNotes';
import { isListedMeeting } from './state/listedMeetings';
import { setCreateDialogOpen, useMeetingsNav } from './state/meetingsNav';
import { detailPollMs } from './state/detailPoll';
import { describeMeeting, graceNoticeText } from './state/meetingPresentation';
import { preJoinParticipantCount, useRecordLiveAttendance } from './state/participantStatus';
import { setActiveMeetingId } from './state/meetingsNav';
import { formatMeetingStatusLabel } from './state/statusLabel';
import { useInlineError } from '../calls/CallControls';
import { MeetingAwayWindow } from './MeetingAwayWindow';
import { MeetingSwitchDialog } from './MeetingSwitchDialog';
import { MeetingPlacementContext } from './state/meetingPlacement';
import { useMeetingAwayEffects } from './state/useMeetingAwayEffects';
import { useMeetingHostActions } from './state/useMeetingHostActions';
import { useMeetingRecording } from './state/useMeetingRecording';
import { formatRecordingStartError } from './state/recordingState';
import { useMeetingSession, type MeetingSessionPhase } from './state/useMeetingSession';
import { getTimezoneIana } from '../../lib/schedule';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { StageAudio } from './stage/StageAudio';
import { useReserveCallWindowBottom } from '../calls/state/callWindowInset';
import { useFullscreen } from './stage/useFullscreen';
import { useIdleControls } from './stage/useIdleControls';
import { usePictureInPicture } from './stage/usePictureInPicture';
import { usePreviewPause } from './stage/usePreviewPause';
import { useStageViewState } from './stage/useStageViewState';
import { usePhoneOpenItem } from '../../components/layout/phone/usePhoneOpenItem';

export const MeetingsModule: React.FC = () => {
  const {
    currentUser,
    getUserById,
    openWorkspaceAsset,
    showToast,
    navigateToEntity,
  } = useAchilles();
  const { canAccess } = useAccess();
  const placement = useContext(MeetingPlacementContext);
  const away = placement.away;
  const { activeMeetingId, createDialogOpen } = useMeetingsNav();
  // On a phone the page hides behind the list until a meeting is opened; its camera waits until then.
  const isPhone = useIsPhone();
  const { meetingOpen } = usePhoneOpenItem();
  const lobbyShown = !isPhone || meetingOpen;
  const viewerZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const isGuest = currentUser.orgRole === 'guest';
  const canCreate = !isGuest && canAccess('meetings');

  const { data: allMeetings = [] } = useMeetingsList({ enabled: canAccess('meetings') });
  // The default pick is a room or schedule item; a call opened by id still resolves below.
  const listedMeetings = allMeetings.filter(isListedMeeting);
  const explicitId = allMeetings.find((m) => m.id === activeMeetingId)?.id ?? null;
  const pinnedId = placement.pinnedId;
  // The session phase as of the last commit: this render's session is driven by the resolved
  // meeting below, so the pin decision reads the phase the previous render reported.
  const knownPhaseRef = useRef<MeetingSessionPhase>('idle');
  // A live session pins its meeting while connected or away, and with no explicit pick list
  // reordering never drops it. While only joining or waiting on this page, an explicit pick
  // of another meeting switches cleanly instead of sticking on the held one.
  const pinHolds =
    pinnedId === null ||
    away ||
    activeMeetingId === null ||
    explicitId === null ||
    explicitId === pinnedId ||
    knownPhaseRef.current === 'connected';
  const resolvedId =
    pinHolds && pinnedId !== null
      ? pinnedId
      : (explicitId ?? listedMeetings[0]?.id ?? pinnedId ?? null);

  // Poll detail on a 3s/5s cadence depending on waiting state or host lobby/live state.
  // First fetch without polling; once detail + session state are known, pollMs adjusts.
  const { data: initialDetail } = useMeetingDetail(resolvedId);
  const sessionState = useMeetingSession(initialDetail, currentUser.id);
  useEffect(() => {
    knownPhaseRef.current = sessionState.phase;
  }, [sessionState.phase]);
  const previewPause = usePreviewPause(resolvedId, sessionState.phase, lobbyShown);

  const isHost = Boolean(
    initialDetail &&
      canAccess('meetings.host') &&
      initialDetail.hostId === currentUser.id
  );

  const pollMs = detailPollMs(initialDetail, sessionState.phase, isHost);

  const { data: meeting = initialDetail } = useMeetingDetail(resolvedId, { pollMs });
  const recording = useMeetingRecording({
    meeting,
    snapshot: sessionState.snapshot,
    isHost,
    onUnexpectedEnd: (message) => showToast('Recording ended', message, 'info'),
  });
  const handleStartRecording = async () => {
    try {
      await recording.startRecording();
    } catch (err) {
      showToast('Could not start recording', formatRecordingStartError(err), 'info');
    }
  };
  const handleStopRecording = async () => {
    try {
      await recording.stopRecording();
    } catch (err) {
      showToast(
        'Could not stop recording',
        formatUserFacingError(err, 'Could not stop recording. Please try again.'),
        'info'
      );
    }
  };
  useRecordLiveAttendance(meeting, sessionState.snapshot);
  const notes = useMeetingNotes(meeting?.id);
  // The chat log lives for the open meeting even while its panel is closed; a call does nothing.
  const chat = useMeetingChat(meeting, currentUser.id);
  const eventAgendaId = useMeetingAgendaDocId(meeting);
  const visibleEvent = useVisibleMeetingEvent(meeting);
  // The linked file is read from the server by id: the stage shows it only after it answers.
  const linkedAssetId = eventAgendaId ?? notes?.linkedAssetId;
  const linkedAssetQuery = useWorkspaceAsset(linkedAssetId ?? null, {
    enabled: Boolean(linkedAssetId),
  });
  const linkedAsset =
    linkedAssetQuery.data && !isRefused(linkedAssetQuery.error)
      ? { id: linkedAssetQuery.data.id, title: linkedAssetQuery.data.title }
      : undefined;
  const canViewLinkedAsset = Boolean(linkedAsset);

  const { hostActions, isHostBusy, onAdmit, onDeny, onMute, onRemove } = useMeetingHostActions(
    meeting,
    showToast
  );

  useEffect(() => {
    if (sessionState.errorMessage) {
      showToast('Meeting error', sessionState.errorMessage, 'info');
    }
  }, [sessionState.errorMessage, showToast]);

  // The side panel: Participants (or Notes when the meeting has notes) by default at 1024 px and
  // wider, none below. A choice the user makes stays until the meeting changes the default.
  const wide = useMediaQuery('(min-width: 1024px)');
  const [panelChoice, setPanelChoice] = useState<MeetingPanel | null | undefined>(undefined);
  const actionFocus = useMeetingActionFocus();
  useEffect(() => {
    if (!actionFocus || !meeting || !notes || actionFocus.meetingId !== meeting.id) return;
    setPanelChoice('notes');
  }, [actionFocus, meeting, notes]);
  // Whether the open chat list sits at the bottom, as reported by the list itself.
  const [chatAtBottom, setChatAtBottom] = useState(true);
  const [addPeopleOpen, setAddPeopleOpen] = useState(false);
  // A closed meeting with no call going on opens as a page of its recordings and notes.
  const pastPage =
    meeting !== undefined &&
    // An instant meeting just ended for everyone lands here too; a scheduled room reopens instead.
    (sessionState.phase === 'idle' || (sessionState.phase === 'ended' && meeting.status === 'ended')) &&
    (meeting.status === 'ended' || describeMeeting(meeting, { joinRefused: sessionState.joinRefused ?? false }).closed !== null);
  const rawPanel =
    panelChoice !== undefined ? panelChoice : defaultMeetingPanel(wide, Boolean(notes) && !pastPage);
  const panel = validMeetingPanel(rawPanel, { isCall: meeting?.kind === 'call', hasNotes: Boolean(notes), pastPage });

  // The unread count and read mark for the open meeting; the mark only moves while the panel is
  // open, the page is visible and the list is at the bottom.
  const { unreadCount } = useMeetingChatSeen({
    meeting,
    currentUserId: currentUser.id,
    messages: chat.messages,
    panelOpen: panel === 'chat' && !away,
    atBottom: chatAtBottom,
  });

  const inline = useInlineError();
  const { suppressPreviewId, connectedAtMs, switchTarget } = useMeetingAwayEffects({
    placement,
    meetingId: meeting?.id,
    phase: sessionState.phase,
    liveMessageId: chat.lastLive?.message?.id ?? null,
    activeMeetingId,
    hasConsentPrompt: Boolean(sessionState.consentPrompt),
    showToast,
    onAway: () => setAddPeopleOpen(false),
  });
  const previewLiveMessage =
    chat.lastLive?.message && chat.lastLive.message.id !== suppressPreviewId
      ? chat.lastLive.message
      : null;

  // Escape closes the desktop panel and returns focus to its bar button. A menu or dialog open
  // inside the stage owns Escape first.
  useEffect(() => {
    if (!panel || !wide || away) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector('[role="menu"], [role="dialog"], [role="alertdialog"]')) return;
      setPanelChoice(null);
      focusMeetingPanelButton(panel);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [panel, wide, away]);
  const stageView = useStageViewState();

  // The fullscreen element is the stage area (the stage, the bar and the side panel). It provides
  // PortalContainerContext with itself, so menus and the sheet show in fullscreen.
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageBox, setStageBox] = useState<HTMLDivElement | null>(null);
  const attachStageBox = useCallback((el: HTMLDivElement | null) => {
    stageRef.current = el;
    setStageBox(el);
  }, []);
  const fullscreen = useFullscreen(stageRef);
  const controlsVisible = useIdleControls(stageRef, { enabled: fullscreen.isFullscreen });
  const connected = sessionState.phase === 'connected';
  const pip = usePictureInPicture(stageRef, connected && !away);
  // A floating call window must not cover this bar while the meeting is connected. Gating on
  // the slot re-runs the measure when the portaled page (and the bar) mount on return.
  const barRef = useRef<HTMLDivElement | null>(null);
  useReserveCallWindowBottom(barRef, connected && !away && (placement.inline || Boolean(placement.slot)));

  let page: React.ReactNode;
  if (!meeting) {
    page = (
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
      </div>
    );
  } else {

  const presentation = describeMeeting(meeting, { joinRefused: sessionState.joinRefused ?? false });
  // Add people is the host's, on a meeting that is not closed and not tied to a calendar event or a call.
  const canAddPeople = isHost && presentation.closed === null && meeting.kind !== 'call' && meeting.calendarEventId === null;
  const showGraceNotice =
    presentation.label === 'Past' &&
    sessionState.phase !== 'connected' &&
    sessionState.phase !== 'joining';
  const openCalendarEvent = () => {
    // The linked event may not be visible to this caller (invited to one occurrence only):
    // open the visible occurrence the fallback found instead.
    if (visibleEvent) {
      useCalendarUiStore.getState().focusCalendarEvent(visibleEvent.id, visibleEvent.seriesId);
      navigateToEntity('calendar');
      return;
    }
    if (!meeting.calendarEventId) return;
    useCalendarUiStore.getState().focusCalendarEvent(meeting.calendarEventId, null);
    navigateToEntity('calendar');
  };

  const participantsNode = (
    <MeetingParticipantsPanel
      meeting={meeting}
      isHost={isHost}
      isBusy={isHostBusy}
      snapshot={sessionState.snapshot}
      getUserById={getUserById}
      onAdmit={onAdmit}
      onDeny={onDeny}
      onMute={onMute}
      onRemove={onRemove}
      onAddPeople={canAddPeople ? () => setAddPeopleOpen(true) : undefined}
      onOpenCalendarEvent={meeting.calendarEventId ? openCalendarEvent : undefined}
      joinRefused={sessionState.joinRefused ?? false}
    />
  );

  const notesNode = notes ? (
    <MeetingNotesPanel
      meetingId={meeting.id}
      meetingTitle={meeting.title}
      isIdle={meeting.status === 'idle'}
      notes={notes}
      isGuest={isGuest}
      getUserById={getUserById}
    />
  ) : null;

  const chatNode =
    meeting.kind !== 'call' ? (
      <MeetingChatPanel
        meeting={meeting}
        chat={chat}
        currentUserId={currentUser.id}
        timeZone={currentUser.timezone}
        getUserById={getUserById}
        showToast={showToast}
        onTurnOnChat={chat.access.showTurnOnChat ? hostActions.onToggleChat : undefined}
        onAtBottomChange={setChatAtBottom}
      />
    ) : null;

  const recordingsNode =
    meeting.kind !== 'call' ? (
      <MeetingRecordingsPanel
        meetingId={meeting.id}
        isHost={isHost}
        viewerZone={viewerZone}
        showToast={showToast}
      />
    ) : null;
  const recordingsCardNode =
    meeting.kind !== 'call' ? (
      <div className="rounded-lg border border-border bg-card p-4 text-foreground">
        <h3 className="mb-3 text-sm font-semibold">Recordings</h3>
        <MeetingRecordingsPanel
          meetingId={meeting.id}
          isHost={isHost}
          viewerZone={viewerZone}
          showToast={showToast}
        />
      </div>
    ) : null;

  // Before joining, the page is Google Meet's "Ready to join?"; the dark stage starts with the call.
  const joinRefused = sessionState.joinRefused ?? false;
  const lobbyPresentation = describeMeeting(meeting, { joinRefused });
  const inLobby =
    (sessionState.phase === 'idle' || sessionState.phase === 'joining') &&
    lobbyPresentation.closed === null &&
    meeting.status !== 'ended';

  const sidePanelProps = {
    onClose: () => setPanelChoice(null),
    participants: participantsNode,
    notes: notesNode,
    chat: chatNode,
    recordings: recordingsNode,
  };

    page = (
    <div className="h-full flex flex-col bg-muted/25 overflow-hidden">
      {/* On a phone the page before joining and the call draw their own top. */}
      {(!isPhone || pastPage) && (
        <MeetingHeader
          meeting={meeting}
          joinRefused={joinRefused}
          onOpenCalendarEvent={meeting.calendarEventId ? openCalendarEvent : undefined}
        />
      )}
      {showGraceNotice && (
        <p className="shrink-0 border-b border-border bg-card px-3 py-1.5 text-xs text-muted-foreground sm:px-6">
          {graceNoticeText(meeting.expiresAt, undefined, viewerZone)}
        </p>
      )}

      <div ref={attachStageBox} data-stage-box="" className="flex-1 min-h-0 flex overflow-hidden">
        <PortalContainerContext.Provider value={stageBox}>
          {pastPage ? (
            <div className="flex-1 min-h-0 min-w-0">
              <MeetingPastView
                meeting={meeting}
                closed={lobbyPresentation.closed === 'expired' ? 'expired' : 'ended'}
                endReasonLabel={meeting.status === 'ended' ? formatMeetingStatusLabel(meeting) : undefined}
                toolbar={
                  <div data-controls="" className="flex shrink-0 items-center gap-1">
                    <LobbyPanelButtons
                      meeting={meeting}
                      panel={panel}
                      onPanelChange={setPanelChoice}
                      unreadCount={unreadCount}
                      notesAvailable={false}
                      recordingsAvailable={false}
                    />
                  </div>
                }
                isHost={isHost}
                isGuest={isGuest}
                viewerZone={viewerZone}
                showToast={showToast}
                notes={notes}
                getUserById={getUserById}
              />
            </div>
          ) : inLobby ? (
            <div className="flex-1 min-h-0 min-w-0">
              <MeetingLobby
                shown={lobbyShown}
                previewPause={previewPause}
                meeting={meeting}
                sessionState={sessionState}
                currentUser={currentUser}
                isHost={isHost}
                getUserById={getUserById}
                linkedAsset={canViewLinkedAsset ? linkedAsset : undefined}
                onOpenAsset={openWorkspaceAsset}
                recordingsSection={
                  lobbyPresentation.label === 'Past' && meeting.kind !== 'call' ? (
                    <RecordingsSection meetingId={meeting.id} isHost={isHost} viewerZone={viewerZone} showToast={showToast} />
                  ) : undefined
                }
                toolbar={
                  <LobbyPanelButtons
                    meeting={meeting}
                    panel={panel}
                    onPanelChange={setPanelChoice}
                    unreadCount={unreadCount}
                    notesAvailable={Boolean(notes)}
                    hostMenu={
                      showsHostMenu(meeting, isHost, { joinRefused }) ? (
                        <HostMenu
                          meeting={meeting}
                          host={hostActions}
                          side="bottom"
                          triggerClassName={buttonVariants({ variant: 'ghost', size: 'iconSm', className: 'text-muted-foreground' })}
                        />
                      ) : undefined
                    }
                  />
                }
              />
            </div>
          ) : (
          // The call fills the page edge to edge, dark in both themes, as in Google Meet.
          <div className="flex-1 min-h-0 min-w-0 flex flex-col">
            {isPhone && (
              <MeetingPhoneCallTop
                meeting={meeting}
                count={connected ? (sessionState.snapshot?.participants.length ?? 0) : preJoinParticipantCount(meeting)}
                panel={panel}
                onPanelChange={setPanelChoice}
                onBack={() => setActiveMeetingId(null)}
                host={showsHostMenu(meeting, isHost, { joinRefused, connected }) ? hostActions : null}
              />
            )}
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-zinc-950">
              <div className="flex-1 min-h-0 relative">
                <MeetingStage
                  meeting={meeting}
                  sessionState={sessionState}
                  linkedAsset={linkedAsset}
                  canViewLinkedAsset={canViewLinkedAsset}
                  onOpenAsset={openWorkspaceAsset}
                  getUserById={getUserById}
                  view={stageView.view}
                  onViewChange={stageView.setView}
                  effectiveRecording={recording.effectiveRecording}
                  recordingsSection={recordingsCardNode ?? undefined}
                />
                {meeting.kind !== 'call' && (
                  <MeetingChatPreview
                    key={`${currentUser.id}:${meeting.id}`}
                    liveMessage={previewLiveMessage}
                    currentUserId={currentUser.id}
                    panelOpen={panel === 'chat'}
                    canPreview={chat.access.canRead}
                    connected={connected}
                    getUserById={getUserById}
                    onOpenChat={() => setPanelChoice('chat')}
                  />
                )}
              </div>
              {meeting.kind !== 'call' && <RecordingConsentControls controls={sessionState.consentControls} />}
              <div ref={barRef}>
                <MeetingControlBar
                  meeting={meeting}
                  sessionState={sessionState}
                  view={stageView.view}
                  onViewChange={stageView.setView}
                  onPictureInPicture={pip.supported ? () => void pip.enter() : undefined}
                  onAddPeople={canAddPeople ? () => setAddPeopleOpen(true) : undefined}
                  isHost={isHost}
                  host={hostActions}
                  panel={panel}
                  onPanelChange={setPanelChoice}
                  unreadCount={unreadCount}
                  notesAvailable={Boolean(notes)}
                  canRecord={canAccess('meetings.recording')}
                  recordingActive={recording.effectiveRecording.isActive}
                  recordingStatus={recording.effectiveRecording.status}
                  recordingFinishing={recording.effectiveRecording.finishing}
                  recordingStarting={recording.isStarting}
                  recordingStopping={recording.isStopping}
                  onStartRecording={() => void handleStartRecording()}
                  onStopRecording={() => void handleStopRecording()}
                  fullscreen={fullscreen}
                  controlsVisible={controlsVisible}
                  phoneTopRow={isPhone}
                />
              </div>
            </div>
          </div>
          )}

          {panel && wide && <MeetingSidePanel {...sidePanelProps} panel={panel} />}
          {!wide && <MeetingSidePanelDrawer {...sidePanelProps} panel={panel} />}
        </PortalContainerContext.Provider>
      </div>

      {canAddPeople && (
        <AddPeopleDialog meeting={meeting} open={addPeopleOpen} onOpenChange={setAddPeopleOpen} />
      )}
    </div>
    );
  }

  const meetingStartedAtMs = meeting?.startedAt ? Date.parse(meeting.startedAt) : Number.NaN;
  const awayStartedAtMs = Number.isFinite(meetingStartedAtMs)
    ? meetingStartedAtMs
    : (connectedAtMs ?? Date.now());
  // Audio and the recording notice stay at this position while the page portals in and out,
  // so going away neither drops the sound nor closes a notice that is already open.
  return (
    <>
      {placement.inline ? page : !placement.away && placement.slot ? createPortal(page, placement.slot) : null}
      <StageAudio session={sessionState.session} />
      <NewMeetingDialog open={createDialogOpen && canCreate} onOpenChange={setCreateDialogOpen} />
      <PortalContainerContext.Provider value={placement.away ? (placement.noticeHost ?? stageBox) : stageBox}>
        <RecordingConsentDialog
          prompt={sessionState.consentPrompt}
          afterWithdrawal={sessionState.consentControls?.afterWithdrawal}
          onStay={() => sessionState.acceptConsent()}
          onLeave={() => sessionState.declineConsent()}
        />
      </PortalContainerContext.Provider>
      {placement.away && meeting && (
        <MeetingAwayWindow
          meeting={meeting}
          phase={sessionState.phase}
          snapshot={sessionState.snapshot}
          session={sessionState.session}
          stage={stageView.view}
          onStageChange={stageView.setView}
          userOf={getUserById}
          noticeBase={inline.message ?? sessionState.errorMessage}
          onError={inline.report}
          effectiveRecording={recording.effectiveRecording}
          consentControls={sessionState.consentControls}
          startedAtMs={awayStartedAtMs}
          onReturnToMeeting={placement.onReturnToMeeting}
          onLeave={() => void sessionState.leave()}
        />
      )}
      {switchTarget && meeting && pinnedId && (
        <MeetingSwitchDialog
          currentTitle={meeting.title}
          onStay={() => setActiveMeetingId(pinnedId)}
          onLeave={() => void sessionState.leave()}
        />
      )}
    </>
  );
};
