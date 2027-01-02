import { useCallback, useState } from 'react';
import type { DataGroup } from '../../../../../components/ui/data-table';
import type { ProjectHealth } from '../../health';
import type { PortfolioRow } from '../../portfolioData';

export type PortfolioLayout = 'table' | 'gallery' | 'timeline';
export type PortfolioGrouping = 'health' | 'lead' | 'team' | 'product';

export interface PortfolioView {
  layout: PortfolioLayout;
  group: PortfolioGrouping;
  /** Only projects linked to this product; null for all. */
  product: string | null;
  archived: boolean;
}

const DEFAULT: PortfolioView = { layout: 'table', group: 'health', product: null, archived: false };
const LAYOUTS: PortfolioLayout[] = ['table', 'gallery', 'timeline'];
const GROUPS: PortfolioGrouping[] = ['health', 'lead', 'team', 'product'];

const read = (key: string): PortfolioView => {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<PortfolioView> | null;
    if (!raw) return DEFAULT;
    return {
      layout: LAYOUTS.includes(raw.layout as PortfolioLayout) ? (raw.layout as PortfolioLayout) : DEFAULT.layout,
      group: GROUPS.includes(raw.group as PortfolioGrouping) ? (raw.group as PortfolioGrouping) : DEFAULT.group,
      product: typeof raw.product === 'string' ? raw.product : null,
      archived: raw.archived === true,
    };
  } catch {
    return DEFAULT;
  }
};

/** The viewer's Portfolio layout, grouping and filter, kept on this device. */
export function usePortfolioView(userId: string, initial?: Partial<PortfolioView>) {
  const key = `achilles.portfolio.view.${userId}`;
  const [view, setView] = useState<PortfolioView>(() => ({ ...read(key), ...initial }));
  const update = useCallback(
    (patch: Partial<PortfolioView>) =>
      setView((prev) => {
        const next = { ...prev, ...patch };
        try {
          localStorage.setItem(key, JSON.stringify(next));
        } catch {
          // Private mode: the choice lasts for this visit only.
        }
        return next;
      }),
    [key]
  );
  return [view, update] as const;
}

const HEALTH_ORDER: ProjectHealth[] = ['At risk', 'On track', 'Planning', 'Ready to launch', 'Complete', 'Accepted', 'Archived'];

/** Sections for a table: by health (at risk first), lead, team or product. A project in two teams or products shows in both. */
export function groupPortfolio(
  rows: PortfolioRow[],
  group: PortfolioGrouping,
  productName: (key: string) => string,
  /** Every product to list by product, also one without projects in view. */
  allProducts: string[] = []
): DataGroup<PortfolioRow>[] {
  if (group === 'health') {
    return HEALTH_ORDER.map((health) => ({
      key: health,
      label: health,
      rows: rows.filter((r) => r.health.health === health),
      folded: health === 'Archived',
    }));
  }
  if (group === 'product') {
    // By key, not by name: two products may share a name.
    const keys = [...new Set([...allProducts, ...rows.flatMap((r) => r.products)])];
    const sections: DataGroup<PortfolioRow>[] = keys
      .map((key) => ({ key, label: productName(key), rows: rows.filter((r) => r.products.includes(key)) }))
      .sort((a, b) => a.label.localeCompare(b.label));
    const none = rows.filter((r) => r.products.length === 0);
    if (none.length > 0) sections.push({ key: 'none', label: 'No product', rows: none });
    return sections;
  }
  const buckets = new Map<string, PortfolioRow[]>();
  const put = (label: string, row: PortfolioRow) => buckets.set(label, [...(buckets.get(label) ?? []), row]);
  const none = group === 'lead' ? 'No lead' : 'No team';
  for (const row of rows) {
    const labels =
      group === 'lead' ? [row.lead?.name ?? none] : row.teams;
    if (labels.length === 0) put(none, row);
    for (const label of labels) put(label, row);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => (a === none ? 1 : b === none ? -1 : a.localeCompare(b)))
    .map(([label, list]) => ({ key: label, label, rows: list }));
}
