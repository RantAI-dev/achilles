import type { WorkingHours } from '../../api/clients/contacts';
import { FIELD_ERROR_CLASS, INPUT_CLASS, LABEL_CLASS } from './adminFormStyles';

const DAY_LABELS: ReadonlyArray<{ day: number; label: string }> = [
  { day: 1, label: 'Mon' },
  { day: 2, label: 'Tue' },
  { day: 3, label: 'Wed' },
  { day: 4, label: 'Thu' },
  { day: 5, label: 'Fri' },
  { day: 6, label: 'Sat' },
  { day: 7, label: 'Sun' },
];

const DEFAULT_HOURS: WorkingHours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };

export interface WorkingHoursErrors {
  days?: string;
  start?: string;
  end?: string;
}

interface WorkingHoursFieldProps {
  value: WorkingHours | null;
  onChange: (next: WorkingHours | null) => void;
  errors: WorkingHoursErrors;
}

/** Working days and hours in the member's own time zone. `end` may be `24:00`. */
export function WorkingHoursField({ value, onChange, errors }: WorkingHoursFieldProps) {
  const toggleDay = (day: number) => {
    if (!value) return;
    const days = value.days.includes(day) ? value.days.filter((d) => d !== day) : [...value.days, day];
    onChange({ ...value, days: days.sort((a, b) => a - b) });
  };

  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 text-sm text-foreground cursor-pointer">
        <input
          type="checkbox"
          checked={value !== null}
          onChange={(e) => onChange(e.target.checked ? DEFAULT_HOURS : null)}
          className="h-3.5 w-3.5 accent-primary"
        />
        Set working hours
      </label>

      {value && (
        <div className="rounded-md border border-border bg-muted/25 p-3 space-y-3">
          <div>
            <span className={LABEL_CLASS}>Working days</span>
            <div className="mt-1.5 flex flex-wrap gap-1.5" role="group" aria-label="Working days">
              {DAY_LABELS.map(({ day, label }) => {
                const on = value.days.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleDay(day)}
                    className={`h-8 min-w-[3rem] rounded-md border px-2 text-xs font-medium cursor-pointer transition-colors duration-150 ${
                      on
                        ? 'border-primary/40 bg-primary/10 text-primary'
                        : 'border-border bg-background text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            {errors.days && <p role="alert" className={`${FIELD_ERROR_CLASS} mt-1`}>{errors.days}</p>}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="working-hours-start" className={LABEL_CLASS}>
                Start
              </label>
              <input
                id="working-hours-start"
                type="text"
                inputMode="numeric"
                maxLength={5}
                placeholder="09:00"
                value={value.start}
                aria-invalid={Boolean(errors.start)}
                onChange={(e) => onChange({ ...value, start: e.target.value })}
                className={`${INPUT_CLASS} font-mono`}
              />
              {errors.start && <p role="alert" className={FIELD_ERROR_CLASS}>{errors.start}</p>}
            </div>
            <div className="space-y-1.5">
              <label htmlFor="working-hours-end" className={LABEL_CLASS}>
                End
              </label>
              <input
                id="working-hours-end"
                type="text"
                inputMode="numeric"
                maxLength={5}
                placeholder="18:00"
                value={value.end}
                aria-invalid={Boolean(errors.end)}
                onChange={(e) => onChange({ ...value, end: e.target.value })}
                className={`${INPUT_CLASS} font-mono`}
              />
              {errors.end && <p role="alert" className={FIELD_ERROR_CLASS}>{errors.end}</p>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
