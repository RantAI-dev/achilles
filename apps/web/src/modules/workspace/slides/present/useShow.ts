/* Which slide of the show is on the screen. The place is kept by id, so that it holds while the deck changes. */
import { useEffect, useState } from 'react';

export interface ShowSlide {
  id: string;
  name: string | null;
  hidden: boolean;
}

interface State {
  /** `null`: the page after the last slide. */
  at: string | null;
  /** What is left going forward, which a transition draws under the slide that comes. */
  left: { id: string } | null;
  /** Counts the moves, so that the same transition can run again. */
  move: number;
  /** The list this place was last seen in. */
  order: readonly ShowSlide[];
}

const shownIn = (slides: readonly ShowSlide[]) => slides.filter((slide) => !slide.hidden);

/** Where the show goes on when the slide `gone` is no longer in the deck. */
function nearest(before: readonly ShowSlide[], gone: string, now: readonly ShowSlide[]): string | null {
  const at = before.findIndex((slide) => slide.id === gone);
  if (at < 0) return shownIn(now)[0]?.id ?? null;
  const live = new Set(shownIn(now).map((slide) => slide.id));
  const next = before.slice(at + 1).find((slide) => live.has(slide.id)) ?? [...before.slice(0, at)].reverse().find((slide) => live.has(slide.id));
  // None of the old list is left: it starts over in the new one.
  return next?.id ?? shownIn(now)[0]?.id ?? null;
}

export function useShow(slides: readonly ShowSlide[], start: string, onEnd: (reason?: 'empty') => void) {
  const [state, setState] = useState<State>(() => ({
    at: slides.some((slide) => slide.id === start) ? start : (shownIn(slides)[0]?.id ?? null),
    left: null,
    move: 0,
    order: slides,
  }));
  const [empty, setEmpty] = useState(() => state.at === null);
  const { at } = state;

  if (state.order !== slides) {
    const gone = at !== null && !slides.some((slide) => slide.id === at);
    const to = gone ? nearest(state.order, at, slides) : at;
    if (gone && to === null) setEmpty(true);
    setState({ ...state, at: to, left: gone ? null : state.left, order: slides });
  }

  useEffect(() => {
    if (empty) onEnd('empty');
    // Once: the caller may pass a new function on every render.
  }, [empty]);

  const index = slides.findIndex((slide) => slide.id === at);
  const go = (to: string | null, forward: boolean) =>
    setState((held) => (held.at === to ? held : { ...held, at: to, left: forward && held.at ? { id: held.at } : null, move: held.move + 1 }));
  /** The slide the next step shows, or `null` for the end. */
  const following = at === null ? null : (shownIn(slides.slice(index + 1))[0]?.id ?? null);
  const goTo = (id: string | undefined) => {
    const to = slides.findIndex((slide) => slide.id === id);
    if (to >= 0) go(slides[to].id, at !== null && to > index);
  };

  return {
    at,
    left: state.left,
    move: state.move,
    /** From 1, hidden slides counted; 0 on the page after the last one. */
    number: index + 1,
    following,
    next() {
      if (at === null) onEnd();
      else go(following, true);
    },
    back() {
      const before = shownIn(at === null ? slides : slides.slice(0, index)).at(-1);
      if (before) go(before.id, false);
    },
    first: () => goTo(shownIn(slides)[0]?.id),
    last: () => goTo(shownIn(slides).at(-1)?.id),
    /** By number, or by a link: these also reach a hidden slide. */
    goTo,
  };
}

export type Show = ReturnType<typeof useShow>;
