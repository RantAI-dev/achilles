import type { RequestContext } from '../../handlers/auth';
import {
  fieldError,
  paginate,
  parsePageQuery,
  parseRawQuery,
  type FieldError,
} from '../../http';
import { invalidBody } from './validation';

export interface ListPage {
  limit: number;
  after: string | null;
}

export type ListQueryResult =
  | { ok: true; values: Map<string, string>; page: ListPage }
  | { ok: false; response: Response };

const MAX_LIST_LIMIT = 100;

export function parseListQuery(
  ctx: RequestContext,
  allowedFilters: readonly string[]
): ListQueryResult {
  const raw = parseRawQuery(ctx.rawQuery);
  const allowed = new Set(['limit', 'cursor', ...allowedFilters]);
  const errors: FieldError[] = [];
  for (const key of raw.invalidKeys) {
    errors.push(fieldError(key, 'invalid', 'Use a valid query value.'));
  }
  for (const key of raw.values.keys()) {
    if (!allowed.has(key)) {
      errors.push(fieldError(key, 'unknown_field', `Unknown query parameter "${key}".`));
    }
  }
  const parsed = parsePageQuery(raw, { strictDecodeKeys: ['limit', 'cursor'] });
  if (!parsed.ok) {
    errors.push(...parsed.errors);
  }
  if (errors.length > 0 || !parsed.ok) {
    return {
      ok: false,
      response: invalidBody(ctx, errors.length > 0 ? errors : [fieldError('query', 'invalid', 'Use valid query parameters.')]),
    };
  }
  return {
    ok: true,
    values: raw.values,
    page: { limit: Math.min(parsed.page.limit, MAX_LIST_LIMIT), after: parsed.page.after },
  };
}

export function paginateRows<T>(
  rows: readonly T[],
  page: ListPage,
  getId: (row: T) => string
): { data: T[]; nextCursor: string | null } {
  return paginate(rows, getId, { limit: page.limit, after: page.after });
}
