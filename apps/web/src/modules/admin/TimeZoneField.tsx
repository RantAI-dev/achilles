import { useId } from 'react';
import { TIME_ZONES } from './memberProfile';
import { FIELD_ERROR_CLASS, INPUT_CLASS, LABEL_CLASS } from './adminFormStyles';

interface TimeZoneFieldProps {
  value: string | null;
  onChange: (next: string | null) => void;
  error?: string;
}

/** Type to filter the committed zone list; the server accepts only exact names from it. */
export function TimeZoneField({ value, onChange, error }: TimeZoneFieldProps) {
  const listId = useId();
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={`${listId}-input`} className={LABEL_CLASS}>
          Time zone
        </label>
        {value !== null && (
          <button
            type="button"
            onClick={() => onChange(null)}
            className="text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
          >
            No time zone
          </button>
        )}
      </div>
      <input
        id={`${listId}-input`}
        type="text"
        list={listId}
        autoComplete="off"
        placeholder="Start typing, e.g. Asia/Jakarta"
        value={value ?? ''}
        aria-invalid={Boolean(error)}
        onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
        className={INPUT_CLASS}
      />
      <datalist id={listId}>
        {TIME_ZONES.map((zone) => (
          <option key={zone} value={zone} />
        ))}
      </datalist>
      {error && <p role="alert" className={FIELD_ERROR_CLASS}>{error}</p>}
    </div>
  );
}
