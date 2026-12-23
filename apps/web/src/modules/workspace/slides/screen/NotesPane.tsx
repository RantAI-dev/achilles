/* The speaker notes under the slide: read as they are, or open in the text editor. */
import type { Paragraph } from '../deck';
import { Button } from '../../../../components/ui/button';
import { Paragraphs } from '../stage/TextBody';
import { TextEditor, type TextEditorProps } from '../text/TextEditor';
import { placeKey } from '../text/textModel';

interface Props {
  paragraphs: readonly Paragraph[];
  /** Of the slide, for a slide number in the notes. */
  number: number | null;
  editable: boolean;
  /** The notes while they are typed in. */
  text: Omit<TextEditorProps, 'scale'> | null;
  onOpen: () => void;
  onPage: (id: string) => void;
}

export function NotesPane({ paragraphs, number, editable, text, onOpen, onPage }: Props) {
  const blank = paragraphs.every((paragraph) => paragraph.runs.length === 0);
  return (
    <section aria-label="Speaker notes" className="flex h-32 shrink-0 flex-col border-t border-border">
      {/* The colours of the theme, whatever the deck stores: a note is read, not shown. */}
      <div
        data-notes=""
        className="min-h-0 flex-1 overflow-y-auto p-3 text-sm select-text [&_*]:text-foreground! [&_*]:bg-transparent!"
        onClick={(event) => {
          if (editable && !text && !(event.target as Element).closest('a, button')) onOpen();
        }}
      >
        {text ? (
          <TextEditor key={placeKey(text.place)} {...text} scale={1} />
        ) : blank ? (
          <p className="text-muted-foreground">{editable ? 'Click to add speaker notes' : 'No notes for this slide.'}</p>
        ) : (
          <Paragraphs paragraphs={paragraphs} number={number} live={{ onPage }} />
        )}
        {editable && !text && (
          <Button variant="ghost" size="sm" className="sr-only focus-visible:not-sr-only" onClick={onOpen}>
            Edit speaker notes
          </Button>
        )}
      </div>
    </section>
  );
}
