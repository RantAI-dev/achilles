/* What the presenter's window shows: the slide, the next one, the notes and the time. */
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '../../../../components/ui/button';
import { formatElapsedClock } from '../../../meetings/RecordingIndicator';
import type { Page } from '../deck';
import type { ImageUrl } from '../stage/pictures';
import { keepFocus } from './keys';
import { SlideView } from './SlideView';
import type { Timer } from './useTimer';
import { useWindowSize } from './useWindowSize';

interface Props {
  win: Window;
  /** `null` on the page after the last slide. */
  page: Page | null;
  next: Page | null;
  blank: 'black' | 'white' | null;
  number: number;
  total: number;
  timer: Timer;
  notes: ReactNode;
  imageUrl: ImageUrl;
  onBack: () => void;
  onNext: () => void;
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);
  return now;
}

const End = ({ height }: { height: number }) => (
  <p className="flex items-center justify-center rounded-md border border-border text-muted-foreground" style={{ height }}>
    End of the show
  </p>
);

export function PresenterView({ win, page, next, blank, number, total, timer, notes, imageUrl, onBack, onNext }: Props) {
  const [width, height] = useWindowSize(win);
  const now = useNow();
  // Three fifths for the slide on the screen, the rest for what only the presenter needs.
  const main = Math.floor((width - 36) * 0.6);
  const side = width - 36 - main;
  const mainHeight = Math.max(0, height - 130);
  const nextHeight = Math.floor(mainHeight * 0.35);

  return (
    <div className="flex h-screen flex-col gap-3 overflow-hidden bg-background p-3 text-sm text-foreground">
      <header onPointerDown={keepFocus} className="flex items-center justify-between gap-3">
        <span data-clock className="tabular-nums">
          {new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
        </span>
        <div className="flex items-center gap-1">
          <span data-timer className="mr-1 text-lg tabular-nums">
            {formatElapsedClock(timer.seconds(now))}
          </span>
          <Button variant="outline" size="iconSm" aria-label={timer.running ? 'Pause timer' : 'Resume timer'} title={timer.running ? 'Pause timer' : 'Resume timer'} onClick={timer.toggle}>
            {timer.running ? <Pause className="size-4" /> : <Play className="size-4" />}
          </Button>
          <Button variant="outline" size="iconSm" aria-label="Restart timer" title="Restart timer" onClick={timer.restart}>
            <RotateCcw className="size-4" />
          </Button>
        </div>
        <span className="tabular-nums">{number ? `${number} / ${total}` : 'End'}</span>
      </header>

      <div className="flex min-h-0 flex-1 gap-3">
        <div className="flex flex-col gap-2" style={{ width: main }}>
          {page ? <SlideView page={page} width={main} height={mainHeight} imageUrl={imageUrl} edge /> : <End height={mainHeight} />}
          {blank && <p className="text-center text-muted-foreground">The audience sees a {blank} screen.</p>}
        </div>
        <div className="flex min-h-0 flex-col gap-2" style={{ width: side }}>
          {page && (
            <>
              <h2 className="text-xs font-medium text-muted-foreground">Next</h2>
              {next ? <SlideView page={next} width={side} height={nextHeight} imageUrl={imageUrl} edge /> : <End height={nextHeight} />}
            </>
          )}
          {notes}
        </div>
      </div>

      <footer onPointerDown={keepFocus} className="flex justify-center gap-2">
        <Button variant="secondary" onClick={onBack}>
          <ChevronLeft className="size-4" /> Previous slide
        </Button>
        <Button onClick={onNext}>
          Next slide <ChevronRight className="size-4" />
        </Button>
      </footer>
    </div>
  );
}
