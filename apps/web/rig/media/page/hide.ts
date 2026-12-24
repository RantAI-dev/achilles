export interface Hidden {
  asked: number;
  /** The last picture before the hole and the first one after it. */
  before: number;
  after: number;
}

/**
 * Known fault: a hole of a given length between two pictures. It opens right after a picture that is
 * still counted, and closes with the picture nearest to the asked length, so what is made differs
 * from what is asked by at most half the time between two pictures.
 */
export function pictureHole(done: (hidden: Hidden) => void) {
  let asked: number | null = null;
  let from: number | null = null;
  let last = 0;
  let apart = 0;
  return {
    ask(ms: number) {
      asked = ms;
      from = null;
    },
    /** Whether the picture shown at `t` has to be kept from the instrument. */
    hides(t: number): boolean {
      if (asked !== null && from !== null) {
        if (t < from + asked - apart / 2) return true;
        done({ asked, before: from, after: t });
        asked = null;
        from = null;
      } else {
        apart = Math.min(t - last, 200);
        if (asked !== null) from = t;
      }
      last = t;
      return false;
    },
  };
}
