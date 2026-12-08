import React from 'react';
import { Check, Mic, MicOff, PhoneOff, UserMinus, VolumeX, X } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import type { MediaSessionSnapshot } from '../../api/media/mediaSession';
import { Button } from '../../components/ui/button';
import { UserAvatar } from '../../components/ui/UserAvatar';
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
  onMuteAll: () => void;
  onEndForAll: () => void;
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
  onMuteAll,
  onEndForAll,
}) => {
  const waitingParticipants = meeting.participants.filter(
    (p) => p.admissionState === 'waiting'
  );
  const rosterParticipants = meeting.participants.filter(
    (p) => p.admissionState !== 'waiting' && p.admissionState !== 'rejected'
  );
  const micOnByUserId = new Map(
    (snapshot?.participants ?? []).map((p) => [p.userId, p.micOn] as const)
  );

  return (
    <div className="space-y-4">
      {isHost && meeting.status !== 'ended' && (
        <div className="flex flex-wrap items-center gap-2">
          {meeting.status === 'live' && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isBusy}
              onClick={onMuteAll}
            >
              <VolumeX className="h-3.5 w-3.5" />
              <span>Mute everyone</span>
            </Button>
          )}
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={isBusy}
            onClick={onEndForAll}
          >
            <PhoneOff className="h-3.5 w-3.5" />
            <span>End meeting for all</span>
          </Button>
        </div>
      )}

      {isHost && waitingParticipants.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Lobby ({waitingParticipants.length})
          </h3>
          <div className="space-y-2">
            {waitingParticipants.map((p) => {
              const user = getUserById(p.userId);
              return (
                <div
                  key={p.userId}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/35 p-2.5"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <UserAvatar user={user} size="sm" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{user.name}</p>
                      <p className="text-xs text-muted-foreground">Waiting in lobby</p>
                    </div>
                  </div>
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
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Participants ({rosterParticipants.length})
        </h3>
        <div className="space-y-2">
          {rosterParticipants.map((p) => {
            const user = getUserById(p.userId);
            const isParticipantHost = p.userId === meeting.hostId;
            const micOn = micOnByUserId.get(p.userId);
            return (
              <div
                key={p.userId}
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/60 p-2.5"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <UserAvatar user={user} size="sm" />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground truncate">
                      {user.name}
                      {isParticipantHost ? ' (Host)' : ''}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {p.isConnected ? 'Connected' : 'Invited'}
                    </p>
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
                  {isHost && !isParticipantHost && meeting.status !== 'ended' && (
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
    </div>
  );
};
