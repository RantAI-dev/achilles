/**
 * When the next picture is due. A plain timer of 66.7 ms runs at 15.15 a second, because browsers cut
 * it to whole milliseconds. The encoder lets 15 pass, holds the rest back, and the delay of the
 * picture then goes up and down by a whole picture every seven seconds. Times that were missed are
 * left out and not caught up on, so that a sender that is too slow shows.
 */
export function nextBeat(due: number, now: number, period: number): number {
  return due + period * Math.max(1, Math.ceil((now - due) / period));
}
