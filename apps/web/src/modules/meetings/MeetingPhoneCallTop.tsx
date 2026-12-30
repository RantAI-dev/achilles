import React from 'react';
import { ChevronDown, Users } from 'lucide-react';
import type { MeetingDetail } from '../../api/clients/meetings';
import { cn } from '../../lib/cn';
import { HostMenu, type MeetingHostActions } from './HostMenu';
import { peopleLabel, useClock } from './MeetingBarTitle';
import type { MeetingPanel } from './MeetingSidePanel';

/** Round dark buttons over the call, as in Google Meet on a phone. */
export const CALL_ROUND_BUTTON =
  'grid h-11 w-11 shrink-0 place-items-center rounded-full bg-white/10 text-white transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] hover:bg-white/15 active:scale-[0.92] motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-white/60';

interface MeetingPhoneCallTopProps {
  meeting: MeetingDetail;
  count: number;
  panel: MeetingPanel | null;
  onPanelChange: (panel: MeetingPanel | null) => void;
  onBack: () => void;
  /** Null when the viewer is not the host. */
  host: MeetingHostActions | null;
}

/**
 * The call's top row on a phone, in place of the page header: back to the list, the title with
 * the clock and how many are here, then Participants and the host's controls.
 */
export const MeetingPhoneCallTop: React.FC<MeetingPhoneCallTopProps> = ({ meeting, count, panel, onPanelChange, onBack, host }) => {
  const clock = useClock();
  return (
    <div className="flex shrink-0 items-center gap-2 bg-zinc-950 px-3 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))] text-white">
      <button type="button" aria-label="Back to meetings" onClick={onBack} className={CALL_ROUND_BUTTON}>
        <ChevronDown aria-hidden="true" className="h-5 w-5" />
      </button>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-semibold">{meeting.title}</p>
        <p className="truncate text-xs text-zinc-400 tabular-nums">
          {clock} · {peopleLabel(count)}
        </p>
      </div>
      <button
        type="button"
        aria-label="Participants"
        aria-pressed={panel === 'participants'}
        data-meeting-panel-button="participants"
        onClick={() => onPanelChange(panel === 'participants' ? null : 'participants')}
        className={cn(CALL_ROUND_BUTTON, panel === 'participants' && 'bg-white/20')}
      >
        <Users aria-hidden="true" className="h-5 w-5" />
      </button>
      {host && <HostMenu meeting={meeting} host={host} side="bottom" triggerClassName={CALL_ROUND_BUTTON} />}
    </div>
  );
};
