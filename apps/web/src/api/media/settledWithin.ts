/** Waits for `work` to end, in whatever way, at most `ms`. True when it ended in that time. Never fails. */
export async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  const ended = await Promise.race([work.then(() => true, () => true), cap]);
  clearTimeout(timer);
  return ended;
}
