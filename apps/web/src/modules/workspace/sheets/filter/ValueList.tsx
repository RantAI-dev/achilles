/**
 * The values of a column with a tick each. It is one stop of the Tab key, walked with the arrows,
 * and draws only the rows in view, as a column may hold thousands of values.
 */
import { Check } from 'lucide-react';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { cn } from '../../../../lib/cn';

const ROW = 28;
const VIEW = 8;
const SPARE = 4;

interface ValueListProps {
  texts: readonly string[];
  ticked(text: string): boolean;
  onToggle(text: string): void;
}

export function ValueList({ texts, ticked, onToggle }: ValueListProps) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [held, setActive] = useState(0);
  const active = Math.max(0, Math.min(held, texts.length - 1));
  const first = Math.max(0, Math.floor(top / ROW) - SPARE);
  const end = Math.min(texts.length, first + VIEW + 2 * SPARE);
  const drawn = Array.from({ length: Math.max(0, end - first) }, (_, i) => first + i);
  // The one the keys are on is always there to be named.
  if (texts.length > 0 && (active < first || active >= end)) drawn.push(active);

  const move = (to: number) => {
    const next = Math.max(0, Math.min(to, texts.length - 1));
    setActive(next);
    const start = next * ROW;
    const at = Math.max(start + ROW - VIEW * ROW, Math.min(top, start));
    if (at === top) return;
    if (box.current) box.current.scrollTop = at;
    setTop(at);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, number> = {
      ArrowDown: active + 1,
      ArrowUp: active - 1,
      PageDown: active + VIEW,
      PageUp: active - VIEW,
      Home: 0,
      End: texts.length - 1,
    };
    if (event.key in moves) move(moves[event.key]);
    else if (event.key === ' ' && texts.length > 0) onToggle(texts[active]);
    // Enter is OK here as it is in a field.
    else if (event.key === 'Enter') event.currentTarget.closest('form')?.requestSubmit();
    else return;
    event.preventDefault();
  };

  return (
    <div
      ref={box}
      role="listbox"
      aria-label="Values"
      aria-multiselectable="true"
      aria-activedescendant={texts.length > 0 ? `${id}${active}` : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onScroll={(event) => setTop(event.currentTarget.scrollTop)}
      className="group shrink-0 overflow-y-auto rounded-md border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      style={{ height: VIEW * ROW }}
    >
      <div role="presentation" className="relative" style={{ height: texts.length * ROW }}>
        {drawn.map((index) => {
          const text = texts[index];
          const on = ticked(text);
          return (
            <div
              key={index}
              id={`${id}${index}`}
              role="option"
              aria-selected={on}
              aria-setsize={texts.length}
              aria-posinset={index + 1}
              onClick={() => {
                setActive(index);
                onToggle(text);
              }}
              className={cn(
                'absolute inset-x-0 flex cursor-pointer select-none items-center gap-2 px-2 hover:bg-hover',
                index === active && 'group-focus-visible:bg-accent',
              )}
              style={{ top: index * ROW, height: ROW }}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border',
                  on ? 'border-primary bg-primary text-primary-foreground' : 'border-input bg-background',
                )}
              >
                {on && <Check className="h-3 w-3" strokeWidth={3} />}
              </span>
              <span className="truncate">{text === '' ? '(Blanks)' : text}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
