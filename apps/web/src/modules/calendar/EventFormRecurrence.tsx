import React from 'react';
import { AlertTriangle, Repeat } from 'lucide-react';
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
  'h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10';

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
  /** Shown under the occurrence count while a series is edited (rule 5); null otherwise. */
  countHint?: string | null;
  /** Shown when the series zone differs from the viewer's (rule 12); null otherwise. */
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

  return (
    <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <span className="text-xs font-medium text-foreground flex items-center gap-1.5">
            <Repeat className="h-3.5 w-3.5 text-muted-foreground" />
            Repeat
          </span>
          <Select
            value={state.freq}
            onValueChange={(freq) => onChange({ ...state, freq })}
            options={freqOptions}
            aria-label="Repeat"
            className="w-full"
          />
        </div>
        {repeats && (
          <div className="space-y-1.5">
            <label htmlFor="repeat-interval" className="text-xs font-medium text-foreground block">
              Every
            </label>
            <div className="flex items-center gap-2">
              <input
                id="repeat-interval"
                type="number"
                min={1}
                max={100}
                value={state.interval}
                onChange={(e) => onChange({ ...state, interval: Number(e.target.value) })}
                className={`${inputClass} w-20`}
              />
              <span className="text-xs text-muted-foreground">
                {state.freq === 'daily' ? 'day(s)' : state.freq === 'weekly' ? 'week(s)' : state.freq === 'monthly' ? 'month(s)' : 'year(s)'}
              </span>
            </div>
          </div>
        )}
      </div>

      {state.freq === 'weekly' && (
        <div className="space-y-1.5">
          <span className="text-xs font-medium text-foreground block">On</span>
          <div role="group" aria-label="Repeat on weekdays" className="flex flex-wrap gap-1.5">
            {WEEKDAY_CHIPS.map((chip) => {
              const selected = state.weekdays.includes(chip.iso);
              return (
                <button
                  key={chip.iso}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => toggleWeekday(chip.iso)}
                  className={`h-8 min-w-10 rounded-md border px-2 text-xs font-medium ${
                    selected ? 'border-primary bg-primary/10 text-foreground' : 'border-input bg-background text-muted-foreground'
                  }`}
                >
                  {chip.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {zoneNote && <p className="text-xs text-muted-foreground">{zoneNote}</p>}

      {state.freq === 'monthly' && (
        <p className="text-xs text-muted-foreground">{monthlyNote ?? 'Repeats on the same day of the month as the start.'}</p>
      )}

      {repeats && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Ends</span>
            <Select
              value={endKind}
              onValueChange={setEnd}
              options={END_OPTIONS}
              aria-label="Repeat ends"
              className="w-full"
            />
          </div>
          {endKind === 'count' && state.end.kind === 'count' && (
            <div className="space-y-1.5">
              <label htmlFor="repeat-count" className="text-xs font-medium text-foreground block">
                Occurrences
              </label>
              <input
                id="repeat-count"
                type="number"
                min={1}
                max={MAX_REPEAT_COUNT}
                value={state.end.count}
                onChange={(e) => onChange({ ...state, end: { kind: 'count', count: Number(e.target.value) } })}
                className={`${inputClass} w-28`}
              />
              {countHint && <span className="block text-xs text-muted-foreground">{countHint}</span>}
            </div>
          )}
          {endKind === 'until' && state.end.kind === 'until' && (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground block">End date</span>
              <DatePicker
                value={state.end.date}
                onValueChange={(date) => onChange({ ...state, end: { kind: 'until', date } })}
                todayIso={todayIso}
                weekStartsOn={weekStartsOn}
                workingDays={workingDays}
                holidayByDate={holidayByDate}
                aria-label="Repeat end date"
                className="w-full"
              />
            </div>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-center gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {preview && (
        <div className="space-y-1">
          <span className="text-xs font-medium text-foreground block">
            {preview.total === null ? 'Next occurrences' : `Next occurrences (${preview.total} in total)`}
          </span>
          {listCaption && <span className="block text-xs text-muted-foreground">{listCaption}</span>}
          <ul className="space-y-0.5 text-xs text-muted-foreground tabular-nums" aria-label="Upcoming occurrences">
            {preview.next.map((occurrence, idx) => {
              const booked = isConflictedOccurrence(occurrence, roomConflicts);
              return (
                <li key={idx}>
                  {occurrenceLabel(occurrence, timeZone)}
                  {booked ? ' · room booked' : ''}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
};
