/** Used for complete picker options only. Work lists retain server pagination. */
export async function collectWorkPages<T>(
  read: (cursor?: string) => Promise<{ data: T[]; nextCursor?: string | null }>,
  signal?: AbortSignal,
): Promise<T[]> {
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page = await read(cursor);
    signal?.throwIfAborted();
    rows.push(...page.data);
    if (!page.nextCursor) return rows;
    cursor = page.nextCursor;
    if (seen.has(cursor)) throw new Error('Unable to load more Work options.');
    seen.add(cursor);
  }
}
