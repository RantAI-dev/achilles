import type { Transport } from '../http';

export interface PageResponse<T> {
  data: T[];
  nextCursor?: string | null;
}

/** Fetches every cursor page starting at `path?limit=...` until `nextCursor` is null. */
export async function fetchAllPages<T>(
  t: Transport,
  path: string,
  limit = 200,
  signal?: AbortSignal
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  while (true) {
    const url: string =
      cursor === null
        ? `${path}?limit=${limit}`
        : `${path}?limit=${limit}&cursor=${encodeURIComponent(cursor)}`;
    const page: PageResponse<T> = await t.request<PageResponse<T>>({
      method: 'GET',
      path: url,
      signal,
    });
    all.push(...page.data);
    if (page.nextCursor === null || page.nextCursor === undefined) {
      break;
    }
    cursor = page.nextCursor;
  }
  return all;
}
