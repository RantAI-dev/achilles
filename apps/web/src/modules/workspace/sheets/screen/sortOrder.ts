/** The order of a sort: takes the values of the key columns and gives a permutation of the rows. */

/** What a cell holds, calculated. `null` is an empty cell. */
export type SortValue = number | boolean | string | { error: string } | null;

export interface SortColumn {
  /** One value for each row. */
  values: readonly SortValue[];
  descending: boolean;
}

/** Numbers and dates, then texts, then FALSE and TRUE, then errors. */
const rank = (value: Exclude<SortValue, null>): number =>
  typeof value === 'number' ? 0 : typeof value === 'string' ? 1 : typeof value === 'boolean' ? 2 : 3;

function collatorOf(locale: string | undefined): Intl.Collator {
  const options: Intl.CollatorOptions = { sensitivity: 'accent' };
  try {
    return new Intl.Collator(locale, options);
  } catch {
    return new Intl.Collator('en-US', options);
  }
}

/** `order[i]` is the row, counted from 0, that comes `i`th. Rows that are equal keep their order. */
export function sortOrder(columns: readonly SortColumn[], locale: string | undefined): number[] {
  const collator = collatorOf(locale);
  const compare = (a: SortValue, b: SortValue, sign: number): number => {
    // Empty cells are last in both directions, so the sign does not reach them.
    if (a === null || b === null) return Number(a === null) - Number(b === null);
    const kinds = rank(a) - rank(b);
    if (kinds !== 0) return sign * kinds;
    if (typeof a === 'string') return sign * collator.compare(a, b as string);
    return typeof a === 'object' ? 0 : sign * (Number(a) - Number(b));
  };
  return Array.from({ length: columns[0]?.values.length ?? 0 }, (_, i) => i).sort((a, b) => {
    for (const { values, descending } of columns) {
      const found = compare(values[a], values[b], descending ? -1 : 1);
      if (found !== 0) return found;
    }
    return 0;
  });
}

/** The order with the rows that take no part left at their places. */
export function leaving(order: readonly number[], stays: (row: number) => boolean): number[] {
  const moving = order.filter((row) => !stays(row)).values();
  return order.map((_, place) => (stays(place) ? place : moving.next().value!));
}
