import { useRef, useState } from 'react';
import { cn } from '../../../../lib/cn';
import { nameProblem } from './sheetNames';
import { useUnfinished } from './useUnfinished';

interface RenameFieldProps {
  name: string;
  /** `back`: the focus returns to the tab, which it does not after leaving the field. */
  onDone(name: string | null, back: boolean): void;
  /** The field was taken away while the name was still being typed, with that name or null if it says nothing. */
  onGone(typed: string | null): void;
}

export function RenameField({ name, onDone, onGone }: RenameFieldProps) {
  const [value, setValue] = useState(name);
  const done = useRef(false);
  const [opened] = useState(name);
  const finish = useUnfinished(value, (typed) => onGone(typed && typed !== opened ? typed : null));
  const problem = nameProblem(value);
  const end = (result: string | null, back: boolean) => {
    if (done.current) return;
    done.current = true;
    finish();
    onDone(result, back);
  };
  return (
    <span className="relative">
      <input
        aria-label="Sheet name"
        aria-invalid={problem !== null}
        autoFocus
        className={cn(
          'w-40 rounded-md border border-border bg-card px-2 py-1 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
          problem && 'border-destructive',
        )}
        value={value}
        spellCheck={false}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setValue(event.currentTarget.value)}
        onBlur={() => end(problem ? null : value, false)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            end(null, true);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            if (!problem) end(value, true);
          }
        }}
      />
      {problem && (
        <span role="alert" className="absolute bottom-full left-0 z-20 mb-1 w-max max-w-64 rounded-md border border-border bg-popover px-2 py-1 text-xs text-destructive shadow-md">
          {problem}
        </span>
      )}
    </span>
  );
}
