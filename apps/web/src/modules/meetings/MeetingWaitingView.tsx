import React from 'react';
import { CalendarX, Clock, Lock, PhoneOff, ShieldAlert, XCircle } from 'lucide-react';
import { Button } from '../../components/ui/button';
import type { MeetingSessionPhase } from './state/useMeetingSession';

interface MeetingWaitingViewProps {
  phase: Extract<
    MeetingSessionPhase,
    'waiting' | 'declined' | 'not_admitted' | 'locked' | 'removed' | 'ended'
  > | 'expired';
  onBack: () => void;
  /** Full ended label such as "Ended · Ended by host", shown under the ended copy. */
  endReasonLabel?: string;
  /** Hides the Back button; used where going back would offer a Join that a refusal already denied. */
  hideBack?: boolean;
}

const VIEW_COPY: Record<
  MeetingWaitingViewProps['phase'],
  { title: string; subtitle: string; icon: React.ReactNode }
> = {
  waiting: {
    title: 'Waiting for the host to let you in',
    subtitle: 'You will join automatically as soon as the host admits you.',
    icon: <Clock className="h-6 w-6 text-sky-400" />,
  },
  declined: {
    title: 'The host declined your request',
    subtitle: 'You were not admitted to this meeting.',
    icon: <XCircle className="h-6 w-6 text-rose-400" />,
  },
  not_admitted: {
    title: 'The host has not let you into this meeting',
    subtitle: 'Ask the host to admit you.',
    icon: <XCircle className="h-6 w-6 text-rose-400" />,
  },
  locked: {
    title: 'This meeting is locked',
    subtitle: 'The host has locked the room to new participants.',
    icon: <Lock className="h-6 w-6 text-amber-400" />,
  },
  removed: {
    title: 'You were removed from the meeting',
    subtitle: 'The host removed you from this room.',
    icon: <ShieldAlert className="h-6 w-6 text-rose-400" />,
  },
  ended: {
    title: 'This meeting has ended',
    subtitle: 'The room is closed.',
    icon: <PhoneOff className="h-6 w-6 text-zinc-400" />,
  },
  expired: {
    title: 'This meeting link has expired',
    subtitle: 'Links close 30 days after the event ends.',
    icon: <CalendarX className="h-6 w-6 text-zinc-400" />,
  },
};

export const MeetingWaitingView: React.FC<MeetingWaitingViewProps> = ({
  phase,
  onBack,
  endReasonLabel,
  hideBack = false,
}) => {
  const copy = VIEW_COPY[phase];

  return (
    <div className="flex-1 flex flex-col items-center justify-center text-center p-6 gap-3">
      <div className="h-12 w-12 rounded-xl border border-white/10 bg-zinc-900 flex items-center justify-center">
        {copy.icon}
      </div>
      <div className="space-y-1 max-w-sm">
        <h2 className="text-base font-semibold text-zinc-100">{copy.title}</h2>
        <p className="text-xs text-zinc-400">{copy.subtitle}</p>
        {phase === 'ended' && endReasonLabel && (
          <p className="text-xs font-medium text-zinc-300">{endReasonLabel}</p>
        )}
      </div>
      {phase !== 'waiting' && phase !== 'expired' && !hideBack && (
        <Button variant="secondary" size="sm" onClick={onBack}>
          Back to room details
        </Button>
      )}
    </div>
  );
};
