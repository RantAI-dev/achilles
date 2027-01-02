import React, { useEffect, useState } from 'react';
import { Check, Mic, MicOff, UserMinus, UserPlus, X } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import type { MediaSessionSnapshot } from '../../api/media/mediaSession';
import { Button } from '../../components/ui/button';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { MeetingNotLetInGroup } from './MeetingNotLetInGroup';
import { ConnectionQualityBadge } from './stage/ConnectionQualityBadge';
import { describeMeeting } from './state/meetingPresentation';
import { participantStatusLabel } from './state/participantStatus';
import type { UserProfile } from '../../types/achilles';

interface MeetingParticipantsPanelProps {
  meeting: MeetingDetail;
  isHost: boolean;
  isBusy: boolean;
  snapshot: MediaSessionSnapshot | null;
  getUserById: (id: string) => UserProfile;
  onAdmit: (userId: string) => void;
  onDeny: (userId: string) => void;
  onMute: (userId: string) => void;
  onRemove: (userId: string) => void;
  /** Opens the add-people picker. Omitted means the panel offers no add action. */
  onAddPeople?: () => void;
  /** Opens the linked calendar event, for a calendar-linked meeting. */
  onOpenCalendarEvent?: () => void;
  /** A join the server refused on a stale page; closes the meeting like an ended one. */
  joinRefused?: boolean;
}

export const MeetingParticipantsPanel: React.FC<MeetingParticipantsPanelProps> = ({
  meeting,
  isHost,
  isBusy,
  snapshot,
  getUserById,
  onAdmit,
  onDeny,
  onMute,
  onRemove,
  onAddPeople,
  onOpenCalendarEvent,
  joinRefused = false,
}) => {
  // A connected host keeps managing people whatever the cached schedule state says.
  const connectedHere = snapshot?.connection === 'connected';
  const closed = !connectedHere && describeMeeting(meeting, { joinRefused }).closed !== null;
  // A calendar-linked meeting takes its roster from the event, so a direct add would be lost on the next save.
  const canAddHere = isHost && !closed && meeting.kind !== 'call';
  const showAddButton = canAddHere && meeting.calendarEventId === null && Boolean(onAddPeople);
  const showCalendarHint = canAddHere && meeting.calendarEventId !== null;
  const waitingParticipants = meeting.participants.filter(
    (p) => p.admissionState === 'waiting'
  );
  const rosterParticipants = meeting.participants.filter(
    (p) => p.admissionState !== 'waiting' && p.admissionState !== 'rejected'
  );
  const rejectedParticipants = meeting.participants.filter((p) => p.admissionState === 'rejected');
  const micOnByUserId = new Map(
    (snapshot?.participants ?? []).map((p) => [p.userId, p.micOn] as const)
  );
  const roomParticipantByUserId = new Map(
    (snapshot?.participants ?? []).map((p) => [p.userId, p] as const)
  );
  // The detail refreshes every few seconds and LiveKit's webhook writes its presence, so it lags the
  // room. While this client is in the room, the room's own participant list is the live answer.
  const roomUserIds =
    snapshot?.connection === 'connected' ? new Set(snapshot.participants.map((p) => p.userId)) : null;
  const isInRoom = (p: { userId: string; isConnected: boolean }) =>
    roomUserIds ? roomUserIds.has(p.userId) : p.isConnected;
  const live = meeting.status === 'live';
  // Who has been in this live meeting while this panel is open, so someone who left reads
  // "Left" rather than "Invited". Reset per meeting; fed by the room list while connected,
  // else by the server's presence flags.
  const [seenInRoomIds, setSeenInRoomIds] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    setSeenInRoomIds(new Set());
  }, [meeting.id]);
  const effectiveInRoomIds = roomUserIds ?? new Set(
    meeting.participants.filter((p) => p.isConnected).map((p) => p.userId)
  );
  const seenKey = `${meeting.id}:${live && !closed ? [...effectiveInRoomIds].sort().join(',') : ''}`;
  useEffect(() => {
    if (!live || closed) return;
    setSeenInRoomIds((prev) => {
      let next: Set<string> | null = null;
      for (const id of effectiveInRoomIds) {
        if (!prev.has(id)) {
          next ??= new Set(prev);
          next.add(id);
        }
      }
      return next ?? prev;
    });
    // seenKey captures meeting.id, live, closed and the in-room ids.
  }, [seenKey]);
  const inRoomCount = rosterParticipants.filter((p) => isInRoom(p)).length;
  const rosterHeading =
    live && !closed && inRoomCount > 0
      ? `In call (${inRoomCount}) · ${rosterParticipants.length} invited`
      : `Participants (${rosterParticipants.length})`;

  return (
    <div className="space-y-4">
      {isHost && waitingParticipants.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-[13px] font-semibold text-foreground">
            Waiting to join ({waitingParticipants.length})
          </h3>
          <div className="space-y-2">
            {waitingParticipants.map((p) => {
              const user = getUserById(p.userId);
              return (
                <div
                  key={p.userId}
                  className="flex items-center justify-between gap-2 rounded-lg bg-muted/60 px-2 py-2"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <UserAvatar user={user} size="sm" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{user.name}</p>
                      <p className="text-xs text-muted-foreground">Waiting in lobby</p>
                    </div>
                  </div>
                  {!closed && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        type="button"
                        variant="default"
                        size="sm"
                        disabled={isBusy}
                        aria-label={`Admit ${user.name}`}
                        onClick={() => onAdmit(p.userId)}
                      >
                        <Check className="h-3.5 w-3.5" />
                        <span>Admit</span>
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={isBusy}
                        aria-label={`Deny ${user.name}`}
                        onClick={() => onDeny(p.userId)}
                      >
                        <X className="h-3.5 w-3.5" />
                        <span>Deny</span>
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="space-y-2">
        <h3 className="text-[13px] font-semibold text-foreground">{rosterHeading}</h3>
        {showAddButton && (
          <div className="flex justify-end">
            <Button type="button" variant="outline" size="sm" disabled={isBusy} onClick={onAddPeople}>
              <UserPlus className="h-3.5 w-3.5" />
              <span>Add people</span>
            </Button>
          </div>
        )}
        {showCalendarHint && (
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">Add people from the calendar event</p>
            {onOpenCalendarEvent && (
              <Button type="button" variant="ghost" size="sm" onClick={onOpenCalendarEvent}>
                <span>Open event</span>
              </Button>
            )}
          </div>
        )}
        <div className="-mx-2">
          {rosterParticipants.map((p) => {
            const user = getUserById(p.userId);
            const isParticipantHost = p.userId === meeting.hostId;
            const micOn = micOnByUserId.get(p.userId);
            const roomParticipant = roomParticipantByUserId.get(p.userId);
            const statusLabel = participantStatusLabel({
              closed,
              live,
              isParticipantHost,
              inRoom: isInRoom(p),
              seenInRoom: seenInRoomIds.has(p.userId),
            });
            return (
              <div
                key={p.userId}
                className="flex items-center justify-between gap-2 rounded-lg px-2 py-2 transition-colors duration-150 hover:bg-muted/60"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <UserAvatar user={user} size="sm" />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground truncate">
                      {user.name}
                      {isParticipantHost ? ' (Host)' : ''}
                    </p>
                    {statusLabel !== null && (
                      <p className="text-xs text-muted-foreground">{statusLabel}</p>
                    )}
                    {roomParticipant?.connectionQuality && (
                      <ConnectionQualityBadge
                        quality={roomParticipant.connectionQuality}
                        isLocal={roomParticipant.isLocal}
                        variant="panel"
                        className="mt-1"
                      />
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  {micOn !== undefined &&
                    (micOn ? (
                      <span aria-label="Microphone on" role="img">
                        <Mic className="h-3.5 w-3.5 text-emerald-500" />
                      </span>
                    ) : (
                      <span aria-label="Microphone off" role="img">
                        <MicOff className="h-3.5 w-3.5 text-rose-500" />
                      </span>
                    ))}
                  {isHost && !isParticipantHost && !closed && (
                    <>
                      {meeting.status === 'live' && micOn === true && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={isBusy}
                          aria-label={`Mute ${user.name}`}
                          onClick={() => onMute(p.userId)}
                        >
                          <MicOff className="h-3.5 w-3.5" />
                          <span>Mute</span>
                        </Button>
                      )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isBusy}
                      aria-label={`Remove ${user.name}`}
                      onClick={() => onRemove(p.userId)}
                    >
                      <UserMinus className="h-3.5 w-3.5 text-rose-500" />
                    </Button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {isHost && !closed && meeting.kind !== 'call' && (
        <MeetingNotLetInGroup
          rejectedParticipants={rejectedParticipants}
          isBusy={isBusy}
          getUserById={getUserById}
          onLetIn={onAdmit}
        />
      )}
    </div>
  );
};
