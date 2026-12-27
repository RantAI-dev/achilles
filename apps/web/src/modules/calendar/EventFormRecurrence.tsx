import React from 'react';
import { Repeat } from 'lucide-react';
import { toneClass } from '../../lib/calendarTone';
import { PopoverRow } from './EventPopoverParts';
import type { RoomConflictResponse } from '../../api/clients/calendar';
import type { CalendarHolidayMarker } from '../../components/ui/calendar';
import { DatePicker } from '../../components/ui/date-picker';
import { Select, type SelectOption } from '../../components/ui/select';
import { occurrenceLabel, type RulePreview } from './recurrencePreview';
import { isConflictedOccurrence } from './roomConflictLines';
import { useCalendarTodayIso } from './useCalendarTodayIso';
import { MAX_REPEAT_COUNT, type RepeatEnd, type RepeatFreq, type RepeatState } from './recurrenceRule';

const FREQ_OPTIONS: SelectOption<RepeatFreq>[] = [
  { value: 'none', label: 'Does not repeat' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'yearly', label: 'Yearly' },
];

/** Mon to Sun, as ISO weekdays. */
const WEEKDAY_CHIPS: { iso: number; label: string }[] = [
  { iso: 1, label: 'Mon' },
  { iso: 2, label: 'Tue' },
  { iso: 3, label: 'Wed' },
  { iso: 4, label: 'Thu' },
  { iso: 5, label: 'Fri' },
  { iso: 6, label: 'Sat' },
  { iso: 7, label: 'Sun' },
];

const END_OPTIONS: SelectOption<RepeatEnd['kind']>[] = [
  { value: 'never', label: 'Never' },
  { value: 'count', label: 'After a number of occurrences' },
  { value: 'until', label: 'On a date' },
];

const inputClass =
  'h-7 rounded-md bg-muted px-2 text-[13px] tabular-nums text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

interface EventFormRecurrenceProps {
  state: RepeatState;
  onChange: (next: RepeatState) => void;
  /** The message from the parser when the rule is refused; submit stays off while it is set. */
  error: string | null;
  preview: RulePreview | null;
  timeZone: string;
  /** A series being edited keeps repeating: "Does not repeat" is not offered. */
  locked: boolean;
  weekStartsOn: 0 | 1;
  workingDays: readonly number[];
  holidayByDate: ReadonlyMap<string, CalendarHolidayMarker>;
  startDate: string;
  /** Room bookings clashing with the series, so the colliding preview row can be marked. */
  roomConflicts: readonly RoomConflictResponse[];
  /** Says what the list's dates are, for an edit of a series; null for a new event. */
  listCaption?: string | null;
  /** What a monthly series repeats on, when the stored day parts are named; null keeps the default sentence. */
  monthlyNote?: string | null;
  /** Shown under the occurrence count while a series is edited; null otherwise. */
  countHint?: string | null;
  /** Shown when the series zone differs from the viewer's; null otherwise. */
  zoneNote?: string | null;
}

export const EventFormRecurrence: React.FC<EventFormRecurrenceProps> = ({
  state,
  onChange,
  error,
  preview,
  timeZone,
  locked,
  weekStartsOn,
  workingDays,
  holidayByDate,
  startDate,
  roomConflicts,
  listCaption = null,
  monthlyNote = null,
  countHint = null,
  zoneNote = null,
}) => {
  const freqOptions = locked ? FREQ_OPTIONS.filter((o) => o.value !== 'none') : FREQ_OPTIONS;
  const todayIso = useCalendarTodayIso(timeZone);
  const repeats = state.freq !== 'none';
  const endKind = state.end.kind;

  const setEnd = (kind: RepeatEnd['kind']) => {
    if (kind === 'never') onChange({ ...state, end: { kind: 'never' } });
    else if (kind === 'count') onChange({ ...state, end: { kind: 'count', count: 10 } });
    else onChange({ ...state, end: { kind: 'until', date: startDate } });
  };

  const toggleWeekday = (iso: number) => {
    const next = state.weekdays.includes(iso) ? state.weekdays.filter((w) => w !== iso) : [...state.weekdays, iso];
    onChange({ ...state, weekdays: next });
  };

  const unit = state.freq === 'daily' ? 'day(s)' : state.freq === 'weekly' ? 'week(s)' : state.freq === 'monthly' ? 'month(s)' : 'year(s)';
  return (
    <PopoverRow icon={<Repeat />}>
      <div className="-my-1 flex flex-wrap items-center gap-x-1.5">
        <Select variant="property" value={state.freq} onValueChange={(freq) => onChange({ ...state, freq })} options={freqOptions} aria-label="Repeat" className="-ml-2 mr-0" />
        {repeats && (
          <>
            <label htmlFor="repeat-interval" className="text-muted-foreground">Every</label>
            <input id="repeat-interval" type="number" min={1} max={100} value={state.interval}
              onChange={(e) => onChange({ ...state, interval: Number(e.target.value) })} className={`${inputClass} w-12`} />
            <span className="text-muted-foreground">{unit}</span>
          </>
        )}
      </div>

      {state.freq === 'weekly' && (
        <div role="group" aria-label="Repeat on weekdays" className="mt-1.5 flex flex-wrap gap-1">
          {WEEKDAY_CHIPS.map((chip) => {
            const selected = state.weekdays.includes(chip.iso);
            return (
              <button
                key={chip.iso}
                type="button"
                aria-pressed={selected}
                onClick={() => toggleWeekday(chip.iso)}
                className={`h-7 min-w-8 rounded-full px-1.5 text-xs font-medium transition-colors duration-150 cursor-pointer ${
                  selected ? 'bg-brand-soft text-brand-text' : 'bg-muted text-muted-foreground hover:text-foreground'
                }`}
              >
                {chip.label}
              </button>
            );
          })}
        </div>
      )}

      {zoneNote && <p className="mt-1 text-xs text-muted-foreground">{zoneNote}</p>}
      {state.freq === 'monthly' && (
        <p className="mt-1 text-xs text-muted-foreground">{monthlyNote ?? 'Repeats on the same day of the month as the start.'}</p>
      )}

      {repeats && (
        <div className="mt-1 flex flex-wrap items-center gap-x-1.5">
          <span className="text-muted-foreground">Ends</span>
          <Select variant="property" value={endKind} onValueChange={setEnd} options={END_OPTIONS} aria-label="Repeat ends" className="mx-0" />
          {endKind === 'count' && state.end.kind === 'count' && (
            <>
              <label htmlFor="repeat-count" className="sr-only">Occurrences</label>
              <input id="repeat-count" type="number" min={1} max={MAX_REPEAT_COUNT} value={state.end.count}
                onChange={(e) => onChange({ ...state, end: { kind: 'count', count: Number(e.target.value) } })} className={`${inputClass} w-14`} />
              <span className="text-muted-foreground">times</span>
            </>
          )}
          {endKind === 'until' && state.end.kind === 'until' && (
            <DatePicker
              variant="property"
              value={state.end.date}
              onValueChange={(date) => onChange({ ...state, end: { kind: 'until', date } })}
              todayIso={todayIso}
              weekStartsOn={weekStartsOn}
              workingDays={workingDays}
              holidayByDate={holidayByDate}
              aria-label="Repeat end date"
              className="mx-0"
            />
          )}
        </div>
      )}
      {countHint && <p className="text-xs text-muted-foreground">{countHint}</p>}

      {error && <p role="alert" className={`mt-1 text-xs ${toneClass('red')} text-[var(--ce-text)]`}>{error}</p>}

      {preview && (
        <div className="mt-1.5 text-xs text-muted-foreground">
          <span className="block">{preview.total === null ? 'Next occurrences' : `Next occurrences (${preview.total} in total)`}</span>
          {listCaption && <span className="block">{listCaption}</span>}
          <ul className="tabular-nums" aria-label="Upcoming occurrences">
            {preview.next.map((occurrence, idx) => (
              <li key={idx}>
                {occurrenceLabel(occurrence, timeZone)}
                {isConflictedOccurrence(occurrence, roomConflicts) ? ' · room booked' : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
    </PopoverRow>
  );
};
