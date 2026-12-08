import { useEffect, useRef } from 'react';
import { Mic, MicOff, PhoneOff, Video, VideoOff } from 'lucide-react';
import type { CallSnapshot } from '../../api/clients/calls';
import { useMeetingDetail } from '../../api/queries/useMeetings';
import { Button } from '../../components/ui/button';
import { useAchilles } from '../../store/AchillesContext';
import { ParticipantTile } from '../meetings/ParticipantTile';
import { useCallPeople } from './useCallPeople';
import { useMeetingSession } from '../meetings/state/useMeetingSession';
import { formatCallDuration } from './callLabels';
import { useNow } from './useNow';

export interface CallDockProps {
  call: CallSnapshot;
  /** `connecting`: answered or started here. `live` and `rejoinable`: see the shell's call phase. */
  phase: 'connecting' | 'live' | 'rejoinable';
  userId: string;
  /** The person's name or the group name, for the rejoin bar. */
  title: string;
  /** This tab started or accepted the call. Only such a call joins the media on its own (R2). */
  owned: boolean;
  /** The user chose "Accept with audio only" for this call (R6). */
  audioOnly: boolean;
  /** Set when the user pressed Rejoin for this call; the dock joins once per value (R3). */
  rejoinNonce: number | null;
  onMediaConnected: (callId: string) => void;
  onRejoin: () => void;
  onHangUp: (callId: string) => Promise<void> | void;
  /** The media session ended by itself: the active list is fetched again. */
  onRefresh: () => void;
}

/**
 * The call's media dock. It uses the meetings module's session and tiles unchanged, so there is no
 * second media layer. It joins the media only for a call this tab owns, or when the user presses Rejoin.
 */
export function CallDock(props: CallDockProps) {
  const { call, phase, userId, title, owned, audioOnly, rejoinNonce, onMediaConnected, onRejoin, onHangUp, onRefresh } =
    props;
  const { showToast } = useAchilles();
  const people = useCallPeople();
  const detail = useMeetingDetail(call.meetingId);
  const session = useMeetingSession(detail.data, userId);
  const cameraOn = !audioOnly && call.mediaKind === 'video';
  const autoJoinedFor = useRef<string | null>(null);
  const handledNonce = useRef<number | null>(null);
  const wasConnected = useRef(false);
  const now = useNow();

  // R2 and R6: the owning tab joins once per call, when the meeting detail has loaded.
  const joinSession = session.join;
  const sessionPhase = session.phase;
  useEffect(() => {
    if (!owned || phase !== 'connecting' || !detail.data || sessionPhase !== 'idle') return;
    if (autoJoinedFor.current === call.id) return;
    autoJoinedFor.current = call.id;
    void joinSession({ micOn: true, cameraOn });
  }, [owned, phase, detail.data, sessionPhase, call.id, cameraOn, joinSession]);

  // R3: Rejoin joins the media directly. The meeting participant is already admitted, so no accept.
  useEffect(() => {
    if (rejoinNonce === null || rejoinNonce === handledNonce.current) return;
    if (!detail.data || sessionPhase !== 'idle') return;
    handledNonce.current = rejoinNonce;
    void joinSession({ micOn: true, cameraOn });
  }, [rejoinNonce, detail.data, sessionPhase, cameraOn, joinSession]);

  useEffect(() => {
    if (sessionPhase === 'connected') {
      wasConnected.current = true;
      onMediaConnected(call.id);
    } else if (wasConnected.current) {
      wasConnected.current = false;
      onRefresh();
    }
  }, [sessionPhase, call.id, onMediaConnected, onRefresh]);

  const hangUp = async () => {
    await onHangUp(call.id);
    await session.leave();
  };

  const snapshot = session.snapshot;
  if (sessionPhase !== 'connected' || !snapshot) {
    const waiting = phase === 'connecting' || sessionPhase === 'joining' || sessionPhase === 'waiting';
    return (
      <section aria-label="Call" className="fixed bottom-4 right-4 z-40 flex max-w-[calc(100vw-2rem)] items-center gap-3 rounded-full border border-border bg-card px-4 py-2 shadow-lg">
        {waiting ? (
          <span className="text-sm text-muted-foreground">Connecting…</span>
        ) : (
          <>
            <span className="truncate text-sm text-foreground">You&apos;re in a call with {title}</span>
            <Button size="sm" aria-label="Rejoin call" onClick={onRejoin}>
              Rejoin
            </Button>
          </>
        )}
        <Button variant="destructive" size="sm" aria-label="Hang up" onClick={() => void hangUp()}>
          <PhoneOff className="h-3.5 w-3.5" />
          Hang up
        </Button>
        {session.errorMessage && <span className="sr-only">{session.errorMessage}</span>}
      </section>
    );
  }

  const local = snapshot.participants.find((p) => p.isLocal);
  const micOn = local?.micOn ?? false;
  const camOn = local?.cameraOn ?? false;
  const answeredMs = call.answeredAt ? now - Date.parse(call.answeredAt) : 0;
  const toggle = (fn: 'setMicrophone' | 'setCamera', on: boolean) => {
    session.session?.[fn](on).catch(() => showToast('Could not change the device', undefined, 'info'));
  };

  return (
    <section aria-label="Call dock" className="fixed bottom-4 right-4 z-40 flex w-[22rem] max-w-[calc(100vw-2rem)] flex-col rounded-2xl border border-border bg-card text-card-foreground shadow-xl">
      <header className="flex items-center justify-between gap-2 px-4 py-2.5">
        <span className="truncate text-sm font-semibold">{title}</span>
        <span className="tabular-nums text-xs text-muted-foreground">{formatCallDuration(answeredMs)}</span>
      </header>
      <div className="grid grid-cols-2 gap-2 px-3 pb-3">
        {snapshot.participants.map((p) => {
          const user = people.userOf(p.userId);
          if (!user) return null;
          return (
            <ParticipantTile
              key={p.identity}
              participant={p}
              user={user}
              session={session.session}
              reactions={snapshot.reactions.filter((r) => r.userId === p.userId)}
              isHostParticipant={false}
            />
          );
        })}
      </div>
      {session.errorMessage && <p className="px-4 pb-2 text-xs text-muted-foreground">{session.errorMessage}</p>}
      <footer className="flex items-center justify-between gap-2 border-t border-border px-3 py-2.5">
        <div className="flex items-center gap-2">
          <Button
            variant={micOn ? 'outline' : 'secondary'}
            size="iconSm"
            aria-label={micOn ? 'Mute microphone' : 'Unmute microphone'}
            onClick={() => toggle('setMicrophone', !micOn)}
          >
            {micOn ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
          </Button>
          {call.mediaKind === 'video' && (
            <Button
              variant={camOn ? 'outline' : 'secondary'}
              size="iconSm"
              aria-label={camOn ? 'Turn camera off' : 'Turn camera on'}
              onClick={() => toggle('setCamera', !camOn)}
            >
              {camOn ? <Video className="h-4 w-4" /> : <VideoOff className="h-4 w-4" />}
            </Button>
          )}
        </div>
        <Button variant="destructive" size="sm" aria-label="Hang up" onClick={() => void hangUp()}>
          <PhoneOff className="h-3.5 w-3.5" />
          Hang up
        </Button>
      </footer>
    </section>
  );
}
