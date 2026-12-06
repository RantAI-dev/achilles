import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Combobox } from '@base-ui/react/combobox';
import { INPUT_CLASS } from './adminFormStyles';
import { filterTimeSteps, parseTimeOfDay, TIME_STEPS } from './timeOfDay';

interface TimeOfDayFieldProps {
  id: string;
  value: string;
  onChange: (next: string) => void;
  invalid?: boolean;
  /** The end of a working day may be 24:00. */
  allowMidnight?: boolean;
  placeholder?: string;
}

/**
 * Time of day as a typed combobox in 24-hour format, following the WAI-ARIA combobox pattern. Typing "9",
 * "9:30", "930" or "9.30 pm" filters the 15-minute list, and the value is committed on selection, Enter or
 * blur. Enter with something to commit (typed text or an open list) commits and stays in the form; Enter on
 * an untouched field submits the form. Text that is not a time is committed as typed, so the form's HH:MM
 * check shows its error and nothing is swapped silently.
 */
export function TimeOfDayField({ id, value, onChange, invalid, allowMidnight = false, placeholder }: TimeOfDayFieldProps) {
  // null while the person is not typing: the input then shows the committed value.
  const [query, setQuery] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  // The step Base UI highlights.
  const highlighted = useRef<string | undefined>(undefined);
  // The native keydown that Enter committed. Base UI reports its own selection for that key with this
  // same event, so matching the event ignores exactly that selection, whenever it arrives.
  const enterEvent = useRef<Event | null>(null);
  // The value the last commit reported. A blur commit and the selection Base UI emits when the popup
  // closes can both commit the same step, so a repeated report of the same value is dropped; when the
  // parent has not taken the value, the effect below re-arms so typing it again still commits.
  const lastCommitted = useRef<string | null>(null);
  useEffect(() => {
    if (value !== lastCommitted.current) lastCommitted.current = null;
  }, [value]);
  const steps = useMemo(() => (allowMidnight ? [...TIME_STEPS, '24:00'] : [...TIME_STEPS]), [allowMidnight]);
  const items = useMemo(() => filterTimeSteps(query ?? '', steps, allowMidnight), [query, steps, allowMidnight]);

  const commit = (text: string) => {
    const parsed = parseTimeOfDay(text, allowMidnight);
    const next = parsed ?? text.trim();
    if (next === lastCommitted.current) return;
    lastCommitted.current = next;
    onChange(next);
    setQuery(null);
  };

  return (
    <Combobox.Root
      open={open}
      onOpenChange={(next) => setOpen(next)}
      items={steps}
      // We filter here, so Base UI must not filter again on the same text (it would hide every step).
      filter={null}
      filteredItems={items}
      inputValue={query ?? value}
      onInputValueChange={(next, details) => {
        if (details.reason === 'input-change' || details.reason === 'input-clear') setQuery(next);
      }}
      onItemHighlighted={(next) => {
        highlighted.current = typeof next === 'string' ? next : undefined;
      }}
      onValueChange={(next, details) => {
        // Enter commits on its own (see onKeyDown), so Base UI's selection for that key is ignored.
        if (details.event !== undefined && details.event === enterEvent.current) return;
        if (typeof next === 'string' && items.includes(next)) commit(next);
      }}
      autoHighlight
    >
      <Combobox.Input
        id={id}
        aria-invalid={Boolean(invalid)}
        autoComplete="off"
        placeholder={placeholder}
        onBlur={() => commit(query ?? value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          // Enter only commits while there is something to commit, so a half-typed time never saves the form.
          // With nothing to commit, the Enter is left alone and the browser's implicit submission runs.
          if (query === null && !open) return;
          e.preventDefault();
          // The highlighted step wins when it is on screen (arrow keys), otherwise the typed text.
          const chosen = highlighted.current;
          const text = chosen !== undefined && items.includes(chosen) ? chosen : (query ?? value);
          enterEvent.current = e.nativeEvent;
          flushSync(() => {
            commit(text);
            setOpen(false);
          });
        }}
        className={`${INPUT_CLASS} font-mono`}
      />
      <Combobox.Portal>
        <Combobox.Positioner sideOffset={6} className="z-50">
          <Combobox.Popup className="w-[var(--anchor-width)] max-h-[320px] overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[ending-style]:opacity-0">
            <Combobox.Empty className="px-2.5 py-2 text-sm text-muted-foreground">
              Type a time, for example 9:30 or 9.30 pm.
            </Combobox.Empty>
            <Combobox.List>
              <Combobox.Collection>
                {(step: string) => (
                  <Combobox.Item
                    key={step}
                    value={step}
                    className="flex items-center rounded-md px-2.5 py-1.5 font-mono text-sm text-foreground cursor-pointer outline-none select-none data-[highlighted]:bg-accent data-[selected]:font-semibold"
                  >
                    {step}
                  </Combobox.Item>
                )}
              </Combobox.Collection>
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}
