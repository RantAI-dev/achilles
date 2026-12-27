/** A rule of the log format was broken. `rule` is its number in the format, `offset` the byte where. */
export class Refusal extends Error {
  readonly rule: number;
  readonly offset: number;

  constructor(rule: number, offset: number, why: string) {
    super(why);
    this.rule = rule;
    this.offset = offset;
  }
}

export interface Finding {
  object: string;
  offset: number;
  rule: number;
  /** The track number it is about, where one record can name several. */
  track?: number;
  why: string;
}
