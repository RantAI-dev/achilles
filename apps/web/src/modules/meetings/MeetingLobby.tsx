import React, { useEffect, useRef } from 'react';
import NumberFlow from '@number-flow/react';
import { ChevronLeft, Film, FileText, MessageSquare, Mic, MicOff, NotebookText, Users, Video, VideoOff } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { Button, buttonVariants } from '../../components/ui/button';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { useIsPhone } from '../../lib/phone';
import { getTimezoneIana } from '../../lib/schedule';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import type { UserProfile } from '../../types/achilles';
import { FLOAT_BUTTON } from '../../components/layout/phone/PhoneTitleBar';
import { setActiveMeetingId } from './state/meetingsNav';
import { formatMeetingChatUnreadBadge, meetingChatButtonLabel } from './chat/meetingChatSeen';
import type { MeetingPanel } from './MeetingSidePanel';
import { useDeviceChoice } from './state/deviceChoice';
import { formatOccurrence, useMeetingOccurrence } from './state/meetingSchedule';
import { preJoinParticipantCount } from './state/participantStatus';
import type { MeetingSessionState } from './state/useMeetingSession';
import { useCameraPreview } from './stage/useCameraPreview';

interface MeetingLobbyProps {
  meeting: MeetingDetail;
  sessionState: MeetingSessionState;
  currentUser: UserProfile;
  isHost: boolean;
  getUserById: (id: string) => UserProfile;
  linkedAsset?: { id: string; title: string };
  onOpenAsset: (id: string) => void;
  /** Recordings of an earlier occurrence, for a meeting that is past but still joinable. */
  recordingsSection?: React.ReactNode;
  /** The panel buttons and host menu, top right. */
  toolbar?: React.ReactNode;
  /** False while the page is on screen but hidden, as behind the list on a phone: the camera stays off. */
  shown: boolean;
  /** Paused after a call, so the camera does not come back on by itself; a press on its switch resumes it. */
  previewPause: { paused: boolean; resume: () => void };
}

const firstName = (u: Pick<UserProfile, 'name'>) => u.name.split(' ')[0];

/** "Jordan and Taylor are in the call", the line Google Meet shows before you join. */
export function hereLine(people: Pick<UserProfile, 'name'>[]): string {
  if (people.length === 0) return 'No one else is here yet';
  if (people.length === 1) return `${firstName(people[0])} is in the call`;
  if (people.length === 2) return `${firstName(people[0])} and ${firstName(people[1])} are in the call`;
  return `${firstName(people[0])}, ${firstName(people[1])} and ${people.length - 2} more are in the call`;
}

const TOGGLE =
  'inline-flex h-12 w-12 items-center justify-center rounded-full cursor-pointer transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80';

function PreviewVideo({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  // Mirrored, as every call app shows your own camera.
  return <video ref={ref} autoPlay muted playsInline className="absolute inset-0 h-full w-full -scale-x-100 object-cover" />;
}

/**
 * The page before joining, as Google Meet has it: your camera with its mic and camera switches on
 * the left; the time, who is already in, and Join on the right. The switches show the page's one
 * device choice, so the call, the waiting room and a later return here all keep it.
 */
export const MeetingLobby: React.FC<MeetingLobbyProps> = ({
  meeting,
  sessionState,
  currentUser,
  isHost,
  getUserById,
  linkedAsset,
  onOpenAsset,
  recordingsSection,
  toolbar,
  shown,
  previewPause,
}) => {
  const { deviceChoice } = sessionState;
  const { micOn, cameraOn } = useDeviceChoice(deviceChoice);
  const joining = sessionState.phase === 'joining';
  const isPhone = useIsPhone();
  // The call takes the camera over, so the preview lets go of it as the join starts.
  const camera = useCameraPreview(shown && cameraOn && !joining && !previewPause.paused);
  const timeZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const occurrence = useMeetingOccurrence(meeting);
  const when = occurrence
    ? formatOccurrence(occurrence, Date.now(), timeZone)
    : meeting.kind === 'instant'
      ? 'Instant room'
      : null;
  const here = meeting.participants
    .filter((p) => p.isConnected && p.userId !== currentUser.id)
    .map((p) => getUserById(p.userId));
  const cameraNote =
    !cameraOn ? 'Camera is off' : previewPause.paused ? 'Your camera starts when you join' : camera.state === 'unavailable' ? 'Camera is not available' : null;

  return (
    // data-controls: before joining, this page holds the controls the bar holds in the call.
    <div data-controls className="@container relative h-full min-h-0 overflow-y-auto">
      {/* On a phone the page has no header: back and the panels float over the camera, as on iOS. */}
      {isPhone && (
        <button type="button" aria-label="Back to meetings" onClick={() => setActiveMeetingId(null)} className={cn(FLOAT_BUTTON, 'absolute left-3 top-[max(0.75rem,env(safe-area-inset-top))] z-10 text-foreground')}>
          <ChevronLeft aria-hidden="true" className="h-5 w-5" />
        </button>
      )}
      {toolbar && (
        <div className="absolute right-3 top-3 z-10 flex items-center gap-1 max-md:top-[max(0.75rem,env(safe-area-inset-top))] max-md:h-11 max-md:rounded-full max-md:bg-background/80 max-md:px-1 max-md:shadow-(--float-shadow-sm) max-md:backdrop-blur-xl">
          {toolbar}
        </div>
      )}
      <div className="mx-auto flex min-h-full w-full max-w-[1060px] flex-col justify-center gap-8 px-5 py-14 max-md:justify-start max-md:gap-6 max-md:pb-8 max-md:pt-0 @2xl:px-8 @5xl:px-10">
        <div className="grid items-center gap-8 max-md:gap-5 @2xl:grid-cols-[minmax(0,1fr)_280px] @2xl:gap-10 @5xl:grid-cols-[minmax(0,1fr)_300px] @5xl:gap-12">
          {/* The camera never grows past the window height, so Join stays on screen. */}
          <div className="min-w-0 w-full max-w-[calc((100dvh-260px)*1.6)] justify-self-center">
            <div className="relative aspect-[16/10] overflow-hidden rounded-[14px] bg-zinc-900 text-white max-md:-mx-5 max-md:aspect-square max-md:rounded-none max-md:rounded-b-[28px]">
              {camera.state === 'on' && <PreviewVideo stream={camera.stream} />}
              {camera.state !== 'on' && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3">
                  <UserAvatar user={currentUser} className="[&_.user-avatar]:h-24 [&_.user-avatar]:w-24 [&_.user-avatar]:text-3xl" />
                  {cameraNote && <p className="text-sm text-zinc-300">{cameraNote}</p>}
                </div>
              )}
              <span className="absolute left-3.5 top-3 max-md:hidden text-[13px] font-medium text-white/90 [text-shadow:0_1px_2px_rgb(0_0_0/.4)]">
                {currentUser.name}
              </span>
              <div className="absolute inset-x-0 bottom-4 flex justify-center gap-3">
                <button
                  type="button"
                  aria-label={micOn ? 'Turn off microphone' : 'Turn on microphone'}
                  onClick={() => deviceChoice?.choose({ micOn: !micOn })}
                  className={cn(TOGGLE, micOn ? 'bg-white/15 text-white backdrop-blur-md hover:bg-white/25' : 'bg-destructive text-destructive-foreground hover:bg-destructive/90')}
                >
                  {micOn ? <Mic className="h-5 w-5" /> : <MicOff className="h-5 w-5" />}
                </button>
                <button
                  type="button"
                  aria-label={cameraOn ? 'Turn off camera' : 'Turn on camera'}
                  onClick={() => {
                    previewPause.resume();
                    deviceChoice?.choose({ cameraOn: !cameraOn });
                  }}
                  className={cn(TOGGLE, cameraOn ? 'bg-white/15 text-white backdrop-blur-md hover:bg-white/25' : 'bg-destructive text-destructive-foreground hover:bg-destructive/90')}
                >
                  {cameraOn ? <Video className="h-5 w-5" /> : <VideoOff className="h-5 w-5" />}
                </button>
              </div>
            </div>
            {linkedAsset && (
              <button
                type="button"
                onClick={() => onOpenAsset(linkedAsset.id)}
                className="mt-3.5 inline-flex max-w-full items-center gap-3 rounded-xl bg-muted px-3 py-2.5 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-accent active:scale-[0.98] cursor-pointer"
              >
                <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sky-500/15 text-sky-700 dark:text-sky-300">
                  <FileText className="h-[18px] w-[18px]" />
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-foreground">{linkedAsset.title}</span>
                  <span className="block text-xs text-muted-foreground">Meeting doc</span>
                </span>
              </button>
            )}
          </div>

          <div className="min-w-0">
            <p className="text-xl font-semibold tracking-[-0.01em] text-foreground md:hidden">{meeting.title}</p>
            <h2 className="text-2xl font-semibold tracking-[-0.02em] text-foreground max-md:sr-only">Ready to join?</h2>
            {when && <p className="mt-1 text-sm text-muted-foreground tabular-nums">{when}</p>}
            <div className="mt-5 flex items-center gap-2.5">
              {here.length > 0 && (
                <span className="flex -space-x-2">
                  {here.slice(0, 3).map((u) => (
                    <UserAvatar key={u.id} user={u} size="md" className="[&_.user-avatar]:ring-2 [&_.user-avatar]:ring-background" />
                  ))}
                </span>
              )}
              <p className="text-sm text-muted-foreground">{hereLine(here)}</p>
            </div>
            <Button
              type="button"
              disabled={joining}
              aria-label="Join meeting"
              onClick={() => void sessionState.join()}
              className="mt-4 h-11 w-full text-[15px]"
            >
              {joining ? 'Joining...' : 'Join meeting'}
            </Button>
            <p className="mt-2.5 text-center text-xs text-muted-foreground">
              Joining as {currentUser.name}
              {isHost ? ' · Host' : ''}
            </p>
          </div>
        </div>
        {recordingsSection && <div className="w-full max-w-2xl">{recordingsSection}</div>}
      </div>
    </div>
  );
};

const PANEL_BUTTON = cn(buttonVariants({ variant: 'ghost', size: 'iconSm' }), 'relative text-muted-foreground');

interface LobbyPanelButtonsProps {
  meeting: MeetingDetail;
  panel: MeetingPanel | null;
  onPanelChange: (panel: MeetingPanel | null) => void;
  unreadCount: number;
  notesAvailable: boolean;
  /** False where the page shows the recordings itself. */
  recordingsAvailable?: boolean;
  hostMenu?: React.ReactNode;
}

/** The bar's panel buttons, light, for the page before joining. Names match the bar's. */
export const LobbyPanelButtons: React.FC<LobbyPanelButtonsProps> = ({
  meeting,
  panel,
  onPanelChange,
  unreadCount,
  notesAvailable,
  recordingsAvailable = true,
  hostMenu,
}) => {
  const toggle = (next: MeetingPanel) => onPanelChange(panel === next ? null : next);
  const on = (p: MeetingPanel) => (panel === p ? 'bg-accent text-foreground' : '');
  const count = preJoinParticipantCount(meeting);
  const badge = formatMeetingChatUnreadBadge(unreadCount);
  const notCall = meeting.kind !== 'call';
  return (
    <>
      <button
        type="button"
        aria-label="Participants"
        aria-pressed={panel === 'participants'}
        data-meeting-panel-button="participants"
        onClick={() => toggle('participants')}
        className={cn(PANEL_BUTTON, 'w-auto gap-1.5 px-2', on('participants'))}
      >
        <Users className="h-4 w-4" />
        <NumberFlow value={count} className="text-[13px] tabular-nums" />
      </button>
      {notCall && (
        <button
          type="button"
          aria-label={meetingChatButtonLabel(unreadCount)}
          aria-pressed={panel === 'chat'}
          data-meeting-panel-button="chat"
          onClick={() => toggle('chat')}
          className={cn(PANEL_BUTTON, on('chat'))}
        >
          <MessageSquare className="h-4 w-4" />
          {badge && (
            <span aria-hidden="true" className="absolute -right-0.5 -top-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-badge px-1 text-[11px] font-semibold tabular-nums text-badge-foreground ring-2 ring-background">
              {badge}
            </span>
          )}
        </button>
      )}
      {notesAvailable && (
        <button type="button" aria-label="Notes" aria-pressed={panel === 'notes'} data-meeting-panel-button="notes" onClick={() => toggle('notes')} className={cn(PANEL_BUTTON, on('notes'))}>
          <NotebookText className="h-4 w-4" />
        </button>
      )}
      {notCall && recordingsAvailable && (
        <button type="button" aria-label="Recordings" aria-pressed={panel === 'recordings'} data-meeting-panel-button="recordings" onClick={() => toggle('recordings')} className={cn(PANEL_BUTTON, on('recordings'))}>
          <Film className="h-4 w-4" />
        </button>
      )}
      {hostMenu}
    </>
  );
};
