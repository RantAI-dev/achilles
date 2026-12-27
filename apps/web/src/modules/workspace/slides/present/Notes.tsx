/* The notes of a slide, for the person who presents. */
import { Minus, Plus } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '../../../../components/ui/button';
import type { Paragraph, Run, RunStyle } from '../deck';
import { Paragraphs } from '../stage/TextBody';
import { keepFocus } from './keys';

/** In 1/100 of a point, as a deck holds sizes. */
const SIZES = [1050, 1350, 1800, 2400, 3000];
export const NOTE_SIZE = SIZES[1];

function sized(paragraph: Paragraph, size: number): Paragraph {
  const style = (held: RunStyle): RunStyle => ({ ...held, size });
  return { ...paragraph, base: style(paragraph.base), runs: paragraph.runs.map((run): Run => (run.type === 'break' ? run : { ...run, style: style(run.style) })) };
}

interface Props {
  paragraphs: readonly Paragraph[];
  /** Of the slide, for a slide number in the notes. */
  number: number | null;
  size: number;
  onSize: (size: number) => void;
  /** Opens a slide that a link of the notes names. */
  onPage: (id: string) => void;
  /** More buttons, after the two for the size. */
  children?: ReactNode;
}

export function Notes({ paragraphs, number, size, onSize, onPage, children }: Props) {
  const at = SIZES.indexOf(size);
  return (
    <section aria-label="Notes" className="flex min-h-0 flex-1 flex-col gap-1">
      <div onPointerDown={keepFocus} className="flex items-center gap-1">
        <Button variant="outline" size="iconSm" aria-label="Smaller notes" title="Smaller notes" disabled={at <= 0} onClick={() => onSize(SIZES[at - 1])}>
          <Minus className="size-4" />
        </Button>
        <Button variant="outline" size="iconSm" aria-label="Larger notes" title="Larger notes" disabled={at >= SIZES.length - 1} onClick={() => onSize(SIZES[at + 1])}>
          <Plus className="size-4" />
        </Button>
        {children}
      </div>
      {/* The colours of the theme, whatever the deck stores: a note is read, not shown. */}
      <div
        data-notes
        className="min-h-0 flex-1 touch-pan-y overflow-y-auto rounded-md border border-border bg-background p-3 text-foreground select-text [&_*]:text-foreground! [&_*]:bg-transparent!"
      >
        {paragraphs.length ? (
          <Paragraphs paragraphs={paragraphs.map((paragraph) => sized(paragraph, size))} number={number} live={{ onPage }} />
        ) : (
          <p className="text-sm">No notes for this slide.</p>
        )}
      </div>
    </section>
  );
}
