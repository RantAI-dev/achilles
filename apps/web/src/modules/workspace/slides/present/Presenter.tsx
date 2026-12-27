/* A deck shown over the whole app. */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { Presentation } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import type { Page, Paragraph } from '../deck';
import type { ImageUrl } from '../stage/pictures';
import { cn } from '../../../../lib/cn';
import { BlockedNotice } from './BlockedNotice';
import { MODIFIERS, showKey } from './keys';
import { NOTE_SIZE, Notes } from './Notes';
import { PresenterView } from './PresenterView';
import { ShowBar } from './ShowBar';
import { Slides } from './Slides';
import { usePointing } from './usePointing';
import { usePreload } from './usePreload';
import { usePresenterWindow } from './usePresenterWindow';
import { useTimer } from './useTimer';
import { useTransition } from './useTransition';
import { useHeldFocus, useScreen } from './useScreen';
import { useShow, type ShowSlide } from './useShow';
import { useWindowSize } from './useWindowSize';

export interface PresenterProps {
  slides: readonly ShowSlide[];
  page: (id: string) => Page | null;
  notes: (id: string) => readonly Paragraph[];
  imageUrl: ImageUrl;
  /** The slide that is open. */
  start: string;
  title: string;
  /** The slide the audience sees: at the start and at each change. Not the end page. */
  onShow?: (id: string) => void;
  /** `'empty'`: no slide is left to show. */
  onEnd: (reason?: 'empty') => void;
}

const BLANK = { black: '#000000', white: '#ffffff' };

export function Presenter(props: PresenterProps) {
  const { slides, page, imageUrl, start } = props;
  const screen = useScreen(props.onEnd);
  const onEnd = screen.end;
  const show = useShow(slides, start, onEnd);
  const [blank, setBlank] = useState<keyof typeof BLANK | null>(null);
  const told = useRef<string | null>(null);
  useEffect(() => {
    if (blank || show.at === null || show.at === told.current) return;
    told.current = show.at;
    props.onShow?.(show.at);
  }, [show.at, blank]);
  const [width, height] = useWindowSize(window);
  const digits = useRef('');
  const shown = show.at === null ? null : page(show.at);
  const transition = useTransition(shown, show.left, show.move);
  const next = show.following === null ? null : page(show.following);
  usePreload(next, imageUrl);
  const timer = useTimer();
  const [noteSize, setNoteSize] = useState(NOTE_SIZE);
  const said = show.at === null ? 'End of the show' : [`Slide ${show.number} of ${slides.length}`, slides[show.number - 1]?.name].filter(Boolean).join(', ');

  const onKey = (event: KeyboardEvent) => {
    // The dialog keeps the focus inside; Tab goes round in it.
    if (event.key === 'Tab') return;
    // Nothing below the show gets a key.
    event.stopPropagation();
    if (event.ctrlKey || event.metaKey || event.altKey || MODIFIERS.includes(event.key)) return;
    transition.finish();
    // A focused button or link does its own.
    if ((event.key === 'Enter' || event.key === ' ') && (event.target as Element | null)?.closest?.('button, a[href]')) return;
    const action = showKey(event.key);
    const typed = digits.current;
    digits.current = '';
    if (blank) {
      setBlank(null);
      event.preventDefault();
      if (action !== 'end') return;
    }
    if (/^\d$/.test(event.key)) digits.current = typed + event.key;
    else if (event.key === 'Enter' && typed) show.goTo(slides[Number(typed) - 1]?.id);
    else if (action === 'next') show.next();
    else if (action === 'back') show.back();
    else if (action === 'first') show.first();
    else if (action === 'last') show.last();
    else if (action === 'black' || action === 'white') setBlank(action);
    else if (action === 'window') presenter.open();
    else if (action === 'end') onEnd();
    else return;
    event.preventDefault();
  };

  const presenter = usePresenterWindow({ title: props.title, onOpen: screen.spare, onKey });
  const keys = useRef(onKey);
  useEffect(() => {
    keys.current = onKey;
  });
  useEffect(() => {
    // Before every other listener, so that none of the app sees the key.
    const listen = (event: KeyboardEvent) => keys.current(event);
    window.addEventListener('keydown', listen, true);
    return () => window.removeEventListener('keydown', listen, true);
  }, []);

  const pointing = usePointing({
    next: show.next,
    back: show.back,
    tap: () => (blank ? setBlank(null) : show.next()),
  });
  useHeldFocus(pointing.root);

  const notes = (children?: React.ReactNode) => (
    <Notes paragraphs={show.at === null ? [] : props.notes(show.at)} number={shown?.number ?? null} size={noteSize} onSize={setNoteSize} onPage={show.goTo}>
      {children}
    </Notes>
  );
  const notesHeight = presenter.blocked === 'notes' ? Math.round(height * 0.35) : 0;

  return (
    <BaseDialog.Root open>
      <BaseDialog.Portal>
        <BaseDialog.Popup
          ref={pointing.setRoot}
          initialFocus={() => pointing.root}
          aria-label={`Presenting ${props.title}`}
          className={cn('fixed inset-0 z-50 touch-none outline-none select-none', !pointing.shown && '[&_*]:cursor-none')}
          style={{ background: BLANK.black, cursor: pointing.shown ? undefined : 'none' }}
          {...pointing.handlers}
          onClickCapture={(event) => {
            // A web link opens a tab, and some browsers leave full screen for it.
            if ((event.target as Element).closest('a[href]')) screen.spare();
          }}
        >
          {shown ? (
            <Slides
              page={shown}
              leaving={transition.running && show.left ? page(show.left.id) : null}
              move={show.move}
              width={width}
              height={height - notesHeight}
              imageUrl={imageUrl}
              onPage={show.goTo}
            />
          ) : (
            show.at === null && (
              <p className="flex items-center justify-center text-sm" style={{ color: BLANK.white, height: height - notesHeight }}>
                End of the show. One more step ends it.
              </p>
            )
          )}
          {notesHeight > 0 && (
            // Below the bar stays free, which lies over this corner.
            <div data-controls className="flex flex-col bg-background p-3 pb-14 text-foreground" style={{ height: notesHeight }}>
              {notes(
                <Button variant="ghost" size="sm" className="ml-auto" onClick={presenter.dismiss}>
                  Hide notes
                </Button>,
              )}
            </div>
          )}
          {blank && <div data-blank={blank} className="absolute inset-0" style={{ background: BLANK[blank] }} />}
          <ShowBar shown={pointing.shown} number={show.number} total={slides.length} onBack={show.back} onNext={show.next} onEnd={() => onEnd()} onFocus={pointing.hold}>
            <Button variant="ghost" size="iconSm" aria-label="Presenter's window" title="Presenter's window (S)" onClick={presenter.open}>
              <Presentation className="size-4" />
            </Button>
          </ShowBar>
          {presenter.blocked === 'told' && <BlockedNotice onShowNotes={presenter.showNotes} onDismiss={presenter.dismiss} />}
          <div data-say aria-live="polite" className="sr-only">
            {said}
          </div>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
      {/* Outside the popup, or a click in the other window would also count as one on the slide. */}
      {presenter.win &&
        createPortal(
          <PresenterView
            win={presenter.win}
            page={shown}
            next={next}
            blank={blank}
            number={show.number}
            total={slides.length}
            timer={timer}
            notes={notes()}
            imageUrl={imageUrl}
            onBack={show.back}
            onNext={show.next}
          />,
          presenter.win.document.body,
        )}
    </BaseDialog.Root>
  );
}
