/** Checks on JSON from outside. Each throws, and the reader of the whole answers `null`. */
export function must(holds: boolean): asserts holds {
  if (!holds) throw new TypeError('not this format');
}

export function record(value: unknown): Record<string, unknown> {
  must(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

/** Only an own field counts, so nothing comes from a prototype. */
export const field = (from: Record<string, unknown>, key: string): unknown =>
  (Object.hasOwn(from, key) ? from[key] : undefined);

export function text(value: unknown, max: number): string {
  must(typeof value === 'string' && value.length <= max);
  return value;
}

export function number(value: unknown): number {
  must(typeof value === 'number' && Number.isFinite(value));
  return value;
}

export function whole(value: unknown, min: number, max: number): number {
  const read = number(value);
  must(Number.isInteger(read) && read >= min && read <= max);
  return read;
}

export function entries(value: unknown, max: number): unknown[] {
  must(Array.isArray(value) && value.length <= max);
  return value;
}
