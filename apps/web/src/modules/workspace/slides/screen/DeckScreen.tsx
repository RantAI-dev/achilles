/* One document of a deck on screen: the strip, the slide, the notes, and what is done with them. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { ChevronLeft, ChevronRight, MessageSquarePlus, PanelRight, Play } from 'lucide-react';
import type * as Y from 'yjs';
import { Button } from '../../../../components/ui/button';
import type { DocSession } from '../../../../lib/docSync/types';
import { useMediaQuery } from '../../../../lib/useMediaQuery';
import { CommentsSide } from '../comments/CommentsSide';
import { Composer } from '../comments/Composer';
import { Marks } from '../comments/Marks';
import { anchorFor, draftAt, placeOfComposer, type SlideAnchor } from '../comments/places';
import { useComposing } from '../comments/useComposing';
import { useGoToPlace } from '../comments/useGoToPlace';
import { useOpenAtRequest } from '../comments/useOpenAtRequest';
import { useDeckComments } from '../comments/useDeckComments';
import { useSpots } from '../comments/useOrdered';
import type { Placements } from '../edit/transform';
import { useSelection } from '../edit/selection';
import type { Point } from '../edit/geometry';
import type { BodyPlace } from '../model/deckModel';
import { seedIfEmpty } from '../model/firstContent';
import { Presenter } from '../present/Presenter';
import { PrintDeck } from '../print/PrintDeck';
import type { ImageUrl } from '../stage/pictures';
import type { TextEditorHandle, TextEditorProps } from '../text/TextEditor';
import type { TextModel } from '../text/textModel';
import { changedPages } from './changedPages';
import { createCommands } from './commands';
import { FilmStrip } from './FilmStrip';
import { middle, type Drawn, type Tool } from './insert';
import { isRefused, REFUSALS, STEP_FAILED, useLine } from './messages';
import { bodyName, caretsIn, dragOf, marksOf, peersOn, type Cursor, type Person } from './presence';
import { NotesPane } from './NotesPane';
import { SlideCanvas, type Zoom } from './SlideCanvas';
import type { Strip } from './strip';
import { textStays } from './textPress';
import { Toolbar } from './Toolbar';
import { useDeckVersion, type Deck } from './useDeck';
import type { Send } from './usePresence';
import { useStrip } from './useStrip';

interface Props {
  deck: Deck;
  session: DocSession;
  title: string;
  people: ReadonlyMap<string, Person>;
  send: Send;
  imageUrl: ImageUrl;
  editable: boolean;
  phone: boolean;
  memory: RefObject<Strip>;
  zoom: Zoom;
  onZoom: (zoom: Zoom) => void;
  /** What a person had typed into a text that went away, and where. */
  onLostText: (lost: { words: string; place: BodyPlace; doc: Y.Doc }) => void;
}

interface Open {
  place: BodyPlace;
  at: TextEditorProps['at'];
}

const FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

export function DeckScreen({ deck, session, people, send, title, imageUrl, editable, phone, memory, zoom, onZoom, onLostText }: Props) {
  const version = useDeckVersion(deck);
  const { model, doc } = deck;
  const [line, say] = useLine();
  const [heard, announce] = useLine();
  const slides = model.slides();
  const { strip, pressSlide, chooseSlides } = useStrip(slides, memory, announce);
  const order = strip.order;
  const page = strip.open === null ? null : model.page(strip.open);
  const [selection, select] = useSelection(page?.id ?? '', page?.elements.filter((element) => element.from === page.type).map((element) => element.id) ?? []);
  const [text, setText] = useState<Open | null>(null);
  const [handle, setHandle] = useState<TextEditorHandle | null>(null);
  const [armed, setArmed] = useState<{ tool: Tool; on: string | null } | null>(null);
  const [showing, setShowing] = useState<string | null>(null);
  const [printing, setPrinting] = useState(false);
  const narrow = useMediaQuery('(width < 64rem)');
  const comments = useDeckComments(session);
  const [panelOpen, setPanelOpen] = useState(false);
  const composing = useComposing(comments.store, model, page);
  const root = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const seen = useRef<string | null>(null);
  // A text of a slide that is not open is closed.
  if (text && text.place.page !== strip.open) setText(null);
  // What was picked to draw is for the slide that was open.
  if (armed && armed.on !== strip.open) setArmed(null);
  const tool = armed?.tool ?? null;
  const marks = useMemo(() => marksOf(people.values()), [people]);

  useEffect(() => send({ page: strip.open ?? undefined, sel: selection.length ? [...selection] : undefined }));
  // A drag does not go along to another slide, or past a lost right. A text that closes takes its caret itself.
  useEffect(() => send({ drag: undefined }), [send, page?.id, editable]);

  const liveOrder = () => model.slides().map((slide) => slide.id);
  const choose = (ids: readonly string[]) => chooseSlides(ids, liveOrder());

  const replay = (way: 'undo' | 'redo') => {
    if (!editable) return;
    let result: unknown;
    let changed: ReturnType<typeof changedPages>;
    try {
      changed = changedPages(doc, () => (result = model.history[way]()));
    } catch (error) {
      // The step is lost, and older ones can still be taken.
      console.error('A step of the deck failed', error);
      return say(STEP_FAILED[way]);
    }
    if (isRefused(result)) return say(REFUSALS.undo);
    const list = liveOrder();
    // An undone step shows its slide.
    if (strip.open !== null && changed.has(strip.open)) return;
    const first = list.find((id) => changed.has(id));
    if (first) chooseSlides([first], list);
  };

  const openText = (place: BodyPlace, at: Open['at']) => {
    if (!editable) return;
    // Typing needs the first content in the document; looking does not.
    if (!model.body(place)) seedIfEmpty(doc);
    // At once, so that a typed letter lands in the text.
    if (model.body(place)) flushSync(() => setText({ place, at }));
  };

  const boxed = text && 'element' in text.place ? text.place.element : null;
  const latest = useRef({ replay, editable, page, boxed });
  latest.current = { replay, editable, page, boxed };
  const textModel = useMemo<TextModel>(() => {
    // Nothing more is written to a document that was replaced, or once the right is gone.
    const current = () => session.getSnapshot().doc === doc;
    const writes = () => current() && latest.current.editable && session.getSnapshot().editable;
    return {
      page: (id) => (current() ? model.page(id) : null),
      body: model.body,
      textRules: model.textRules,
      subscribe: model.subscribe,
      history: { undo: () => latest.current.replay('undo'), redo: () => latest.current.replay('redo'), cut: () => model.history.cut() },
      actions: {
        place: (on, changes) => writes() && model.actions.place(on, changes),
        format: (on, ids, change) => writes() && model.actions.format(on, ids, change),
      },
    };
  }, [model, doc, session]);

  useLayoutEffect(() => {
    deck.onStep = ({ place, caret }) => {
      chooseSlides([place.page], liveOrder());
      setText({ place, at: caret ?? 'end' });
    };
  });

  const open = !!text;
  useEffect(() => {
    if (!open) return;
    // A press anywhere else closes the text, and then does what it does.
    const away = (event: PointerEvent) => {
      const { page, boxed } = latest.current;
      const box = page?.elements.find((element) => element.from === page.type && element.id === boxed) ?? null;
      if (!textStays(event, root.current!, page, box)) setText(null);
    };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [open]);

  const commands = createCommands({ model, strip, page, selection, select, choose, say, announce, replay });

  const textProps = ({ place, at }: Open): Omit<TextEditorProps, 'scale'> => ({
    model: textModel,
    place,
    at,
    editable,
    ref: setHandle,
    peers: caretsIn(people.values(), place),
    onCaret: (caret) => send({ cursor: caret ? ({ body: bodyName(place), ...caret } as Cursor) : undefined }),
    onRefused: (why) => say(REFUSALS[why]),
    onLost: (words) => {
      setText(null);
      if (words !== null) onLostText({ words, place, doc });
    },
    onClose: () => {
      setText(null);
      if ('notes' in place) root.current?.focus();
    },
  });

  const draw = (chosen: Tool, { frame, flip }: Drawn) => {
    setArmed(null);
    const id = commands.insert(chosen, frame, flip);
    if (id && chosen.kind === 'text' && page) openText({ page: page.id, element: id }, 'end');
  };
  /** By the pointer it is drawn next; by a key it comes in the middle. */
  const pick = (chosen: Tool, byKey: boolean) => {
    setText(null);
    if (byKey) draw(chosen, middle(chosen, model.size));
    else setArmed({ tool: chosen, on: strip.open });
  };

  const goTo = useGoToPlace({
    model,
    page,
    pressSlide,
    select,
    close: () => {
      setText(null);
      setArmed(null);
    },
  });

  useOpenAtRequest({ session, comments, goTo, openPanel: () => setPanelOpen(true) });

  const present = (start: string | undefined, button?: HTMLElement) => {
    if (start === undefined) return;
    opener.current = button ?? null;
    setText(null);
    setArmed(null);
    setShowing(start);
  };
  const ended = () => {
    if (seen.current !== null && order.includes(seen.current)) pressSlide(seen.current);
    setShowing(null);
  };
  useEffect(() => {
    if (showing === null) opener.current?.focus();
  }, [showing]);

  const startComment = () => {
    if (!page) return;
    setPanelOpen(false);
    comments.store.getState().compose(anchorFor(page, selection, boxed));
  };
  const stage = () => root.current?.querySelector<HTMLElement>('[role="application"]') ?? root.current;
  /** To the open text, else to the boxes of the slide. */
  const toStage = () => (text && handle ? handle.focus() : stage()?.focus({ preventScroll: true }));

  /** By the button or by its key: an open text is closed first, as before a show. */
  const print = () => {
    setText(null);
    setPrinting(true);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const mod = mac ? event.metaKey : event.ctrlKey;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    let act: (() => void) | null = null;
    if (key === 'F5' && !event.altKey) act = () => present(mod && event.shiftKey ? (strip.open ?? undefined) : order[0]);
    else if (mod && key === 'p' && !event.altKey) act = print;
    else if (comments.allowed && (event.ctrlKey || event.metaKey) && event.altKey && !event.shiftKey && event.code === 'KeyM') {
      // Not from a comment being typed, and not where AltGr types a letter by the same keys.
      if (!event.getModifierState('AltGraph') && !(event.target as Element).closest('input, textarea')) act = startComment;
    }
    else if (mod && (key === 'z' || key === 'y') && !event.altKey && !event.defaultPrevented && !(event.target as Element).closest(FIELD)) {
      act = () => replay(key === 'y' || event.shiftKey ? 'redo' : 'undo');
    }
    if (!act) return;
    event.preventDefault();
    act();
  };

  const boxText = text && !('notes' in text.place) ? textProps(text) : null;
  const notesText = text && 'notes' in text.place ? textProps(text) : null;
  const at = order.indexOf(strip.open ?? '');
  const { spots, counts } = useSpots(comments.allowed ? comments.open.threads : [], slides, model.page, version);
  /** To the place of a comment not yet sent, with its form. */
  const resume = (anchor: SlideAnchor) => {
    setPanelOpen(false);
    goTo({ anchor });
    comments.store.getState().compose({ ...anchor });
  };
  const openThread = (threadId: string) => {
    comments.store.getState().select(threadId, 'text');
    setPanelOpen(true);
  };
  const strips = (
    <FilmStrip
      model={model}
      slides={slides}
      strip={strip}
      editable={editable}
      row={phone}
      width={phone ? 96 : narrow ? 72 : 160}
      imageUrl={imageUrl}
      marks={marks}
      comments={counts}
      onComments={openThread}
      commands={commands}
      onPress={pressSlide}
    />
  );

  return (
    <div ref={root} tabIndex={-1} onKeyDown={onKeyDown} className="relative flex h-full min-h-0 w-full bg-background text-foreground outline-none">
      {!phone && <div className={narrow ? 'w-32 shrink-0 border-r border-border' : 'w-56 shrink-0 border-r border-border'}>{strips}</div>}
      <div className="flex min-w-0 flex-1 flex-col">
        {!phone && (
          <Toolbar
            model={model}
            imageUrl={imageUrl}
            editable={editable}
            tool={tool}
            text={text && handle ? { handle, place: text.place } : null}
            zoom={zoom}
            onZoom={onZoom}
            onUndo={() => replay('undo')}
            onRedo={() => replay('redo')}
            onAddSlide={commands.addSlide}
            onPick={pick}
            onPrint={print}
            onComment={comments.allowed && page ? startComment : undefined}
            onPanel={comments.allowed && narrow ? () => setPanelOpen(true) : undefined}
            onPresent={(from, button) => present(from === 'first' ? order[0] : (strip.open ?? undefined), button)}
          />
        )}
        {page ? (
          <SlideCanvas
            page={page}
            zoom={phone ? 'fit' : zoom}
            phone={phone}
            editable={editable}
            imageUrl={imageUrl}
            text={boxText}
            tool={editable ? tool : null}
            onDraw={(box) => tool && draw(tool, box)}
            onLeaveTool={() => setArmed(null)}
            onPage={(id) => pressSlide(id)}
            // A phone only looks: a comment made there goes on the slide.
            choosing={comments.allowed && !phone}
            floating={(scale) => (
              <>
                <Marks page={page} scale={scale} spots={spots} onOpen={openThread} />
                {comments.allowed && composing.form && (
                  <Composer
                    key={draftAt(composing.form)}
                    assetId={session.assetId}
                    store={comments.store}
                    anchor={composing.form}
                    where={composing.where}
                    lost={composing.lost}
                    phone={phone}
                    style={placeOfComposer(page, composing.form, scale)}
                    back={toStage}
                  />
                )}
              </>
            )}
            overlay={{
              selection,
              onSelect: select,
              onEdit: (id: string, point: Point | null) => openText({ page: page.id, element: id }, point ?? 'end'),
              peers: peersOn(people.values(), page),
              onDrag: (places: Placements | null) => send({ drag: places ? dragOf(page.elements.filter((element) => element.from === page.type), places) : undefined }),
              onPlace: commands.place,
              onCommand: commands.box,
            }}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-muted p-4 text-sm">
            <p>This deck has no slides.</p>
            {editable && <Button onClick={() => commands.addSlide()}>Add a slide</Button>}
          </div>
        )}
        {phone ? (
          <>
            {strips}
            <div className="flex shrink-0 items-center justify-center gap-2 border-t border-border p-2">
              <Button variant="outline" size="icon" aria-label="Previous slide" disabled={at <= 0} onClick={() => pressSlide(order[at - 1])}>
                <ChevronLeft aria-hidden="true" className="size-4" />
              </Button>
              {comments.allowed && (
                <>
                  <Button variant="outline" size="icon" aria-label="Comment" disabled={!page} onClick={startComment}>
                    <MessageSquarePlus aria-hidden="true" className="size-4" />
                  </Button>
                  <Button variant="outline" size="icon" aria-label="Side panel" onClick={() => setPanelOpen(true)}>
                    <PanelRight aria-hidden="true" className="size-4" />
                  </Button>
                </>
              )}
              <Button onClick={(event) => present(strip.open ?? undefined, event.currentTarget)}>
                <Play aria-hidden="true" className="size-4" />
                Present
              </Button>
              <Button variant="outline" size="icon" aria-label="Next slide" disabled={at >= order.length - 1} onClick={() => pressSlide(order[at + 1])}>
                <ChevronRight aria-hidden="true" className="size-4" />
              </Button>
            </div>
          </>
        ) : (
          page && (
            <NotesPane
              paragraphs={model.notes(page.id)}
              number={page.number}
              editable={editable}
              text={notesText}
              onOpen={() => openText({ page: page.id, notes: true }, 'end')}
              onPage={(id) => pressSlide(id)}
            />
          )
        )}
      </div>
      {comments.allowed && (
        <CommentsSide
          assetId={session.assetId}
          comments={comments}
          model={model}
          onChoose={goTo}
          version={version}
          onScreen={composing.form && draftAt(composing.form)}
          onResume={resume}
          wide={!narrow && !phone}
          open={panelOpen}
          onOpenChange={setPanelOpen}
          back={() => root.current?.querySelector<HTMLElement>('[role="dialog"] textarea[aria-label="Comment"]') ?? stage()}
        />
      )}
      <p role="status" className={line ? 'absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-md bg-tip px-3 py-2 text-sm text-tip-foreground shadow-lg' : 'sr-only'}>
        {line}
      </p>
      <div data-announce="" aria-live="polite" className="sr-only">
        {heard}
      </div>
      {showing !== null && (
        <Presenter slides={slides} page={model.page} notes={model.notes} imageUrl={imageUrl} start={showing} title={title} onEnd={ended} onShow={(id) => (seen.current = id)} />
      )}
      {printing && <PrintDeck slides={slides} page={model.page} imageUrl={imageUrl} title={title} onDone={() => setPrinting(false)} />}
    </div>
  );
}
