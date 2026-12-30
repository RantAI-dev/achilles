/** Moves an edit onto a newer server copy: untouched fields follow the server, edited ones stay. */
export function rebaseDraft<T extends object>(
  draft: T,
  before: T,
  after: T,
  same: (a: T[keyof T], b: T[keyof T]) => boolean,
) {
  const next = { ...after };
  let edited = false;
  /** Fields someone else changed that are also edited here. */
  const clashed: (keyof T)[] = [];
  for (const key of Object.keys(after) as (keyof T)[]) {
    if (same(draft[key], before[key])) continue;
    next[key] = draft[key];
    if (same(draft[key], after[key])) continue;
    edited = true;
    if (!same(before[key], after[key])) clashed.push(key);
  }
  return { draft: next, edited, clashed };
}

/** The same for a chosen set: what was added or removed here is applied to the newer set. */
export function rebaseIds(draft: readonly string[], before: readonly string[], after: readonly string[]): string[] {
  return [
    ...after.filter((id) => !before.includes(id) || draft.includes(id)),
    ...draft.filter((id) => !before.includes(id) && !after.includes(id)),
  ];
}
