/** The palette, a field for a colour of one's own, and no colour. */
import { useState, type FormEvent } from 'react';
import { Button } from '../../../../../components/ui/button';
import { PALETTE } from './palette';

export const FIELD =
  'h-8 w-full rounded-md border border-border bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/40 aria-invalid:border-destructive';

interface ColorPickerProps {
  current: string | undefined;
  onPick(color: string | null): void;
}

export function ColorPicker({ current, onPick }: ColorPickerProps) {
  const [own, setOwn] = useState(current ?? '');
  const [refused, setRefused] = useState(false);
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const color = own.trim();
    if (/^#[0-9a-f]{6}$/i.test(color)) onPick(color);
    else setRefused(true);
  };
  return (
    <div className="flex w-56 flex-col gap-2">
      <div className="grid grid-cols-6 gap-1">
        {PALETTE.map(([name, color]) => (
          <button
            key={name}
            type="button"
            aria-label={name}
            title={name}
            aria-pressed={current?.toLowerCase() === color.toLowerCase()}
            style={{ backgroundColor: color }}
            className="h-7 w-7 rounded-md border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:ring-2 aria-pressed:ring-primary"
            onClick={() => onPick(color)}
          />
        ))}
      </div>
      <form onSubmit={apply} noValidate className="flex gap-1">
        <input
          aria-label="Own colour"
          aria-invalid={refused}
          placeholder="#RRGGBB"
          spellCheck={false}
          autoComplete="off"
          className={FIELD}
          value={own}
          onChange={(event) => {
            setOwn(event.target.value);
            setRefused(false);
          }}
        />
        <Button type="submit" size="sm">
          Apply
        </Button>
      </form>
      {refused && (
        <p role="alert" className="text-xs text-destructive">
          Type a colour as #RRGGBB
        </p>
      )}
      <Button variant="ghost" size="sm" onClick={() => onPick(null)}>
        None
      </Button>
    </div>
  );
}
