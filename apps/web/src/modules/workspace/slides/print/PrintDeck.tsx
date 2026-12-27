/* Every slide of a deck on a page of its own, drawn beside the app only for as long as the print takes. */
import { memo, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import type { Page, Picture } from '../deck';
import { pagePictures } from '../present/pagePictures';
import { sameSources, type ImageUrl, type PictureSource } from '../stage/pictures';
import { Stage } from '../stage/Stage';
import { printStyle, sheetSize } from './printStyle';
import { useAfterPrint } from './useAfterPrint';
import { usePictures } from './usePictures';

/** Slides drawn before the browser gets a turn again. */
const PART = 5;

export interface PrintDeckProps {
  slides: readonly { id: string; name: string | null; hidden: boolean }[];
  page: (id: string) => Page | null;
  imageUrl: ImageUrl;
  /** The name of the deck, which the file of a print to PDF takes. */
  title: string;
  /** Hidden slides too. */
  hidden?: boolean;
  /** After the print, or once the person stops it. */
  onDone: () => void;
}

interface Read {
  page: Page;
  pictures: readonly Picture[];
}

interface SheetProps {
  page: Page;
  imageUrl: ImageUrl;
  /** What `imageUrl` says now of each picture: the same function may say something else later. */
  sources: readonly PictureSource[];
}

/** Drawn again only when a picture of it has arrived: the parts that follow leave it alone. */
const Sheet = memo(
  function Sheet({ page, imageUrl }: SheetProps) {
    return (
      <div data-print-page style={{ ...sheetSize(page.size), overflow: 'hidden' }}>
        <Stage page={page} scale={1} imageUrl={imageUrl} />
      </div>
    );
  },
  (before, now) => before.page === now.page && sameSources(before.sources, now.sources),
);

export function PrintDeck({ slides, page, imageUrl, title, hidden = false, onDone }: PrintDeckProps) {
  const wanted = slides.filter((slide) => hidden || !slide.hidden);
  const [count, setCount] = useState(PART);
  const [step, setStep] = useState<'preparing' | 'printing' | 'gone'>('preparing');
  const [anyway, setAnyway] = useState(false);
  const drawnCount = Math.min(count, wanted.length);
  const drawn = drawnCount === wanted.length;
  // Each slide is read once, when its part is drawn: a print shows the deck as it then was.
  const [read] = useState(() => new Map<string, Read | null>());
  const parts = wanted.slice(0, drawnCount).flatMap(({ id }) => {
    let held = read.get(id);
    if (held === undefined) {
      const each = page(id);
      held = each && { page: each, pictures: pagePictures(each) };
      read.set(id, held);
    }
    return held ?? [];
  });
  const { ready, missing } = usePictures(parts.flatMap((part) => part.pictures), imageUrl, drawn);
  const size = parts[0]?.page.size;

  const over = useRef(false);
  const finish = () => {
    if (over.current) return;
    over.current = true;
    setStep('gone');
    onDone();
  };

  useEffect(() => {
    if (drawn || step !== 'preparing') return;
    const next = setTimeout(() => setCount((held) => held + PART), 0);
    return () => clearTimeout(next);
  }, [count, drawn, step]);

  const nothing = drawn && parts.length === 0;
  const go = ready && (missing === 0 || anyway);
  useEffect(() => {
    if (nothing) finish();
    else if (go && step === 'preparing') setStep('printing');
  }, [nothing, go, step]);

  useAfterPrint(step === 'printing', title, finish);

  if (step === 'gone') return null;
  const asking = step === 'preparing' && ready && missing > 0 && !anyway;
  return (
    <>
      {size &&
        createPortal(
          <div data-print-list aria-hidden>
            <style>{printStyle(size)}</style>
            {parts.map((part) => (
              <Sheet key={part.page.id} page={part.page} imageUrl={imageUrl} sources={part.pictures.map(imageUrl)} />
            ))}
          </div>,
          document.body,
        )}
      {/* A press beside the dialog would throw the work away. */}
      <Dialog open disablePointerDismissal onOpenChange={(open) => !open && finish()}>
        <DialogContent title="Print" showCloseButton={false} className="max-w-sm">
          <div className="flex flex-col gap-3 p-5 text-sm">
            <p role="status">
              {step === 'printing'
                ? 'The deck was sent to the printer.'
                : asking
                  ? `${missing} ${missing === 1 ? 'picture is' : 'pictures are'} missing.`
                  : `Preparing to print. Slide ${drawnCount} of ${wanted.length}`}
            </p>
            <div className="flex justify-end gap-2">
              <Button variant={step === 'printing' ? 'default' : 'ghost'} size="sm" onClick={finish}>
                {step === 'printing' ? 'Close' : 'Stop'}
              </Button>
              {asking && (
                <Button size="sm" onClick={() => setAnyway(true)}>
                  Print anyway
                </Button>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
