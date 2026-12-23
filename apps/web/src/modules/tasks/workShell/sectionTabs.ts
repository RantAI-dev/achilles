/** One order and one look for a product's or project's sections, wherever that section is drawn. */
export const PRODUCT_SECTIONS = [
  { key: 'overview', label: 'Overview' },
  { key: 'catalog', label: 'Catalog' },
  { key: 'all-work', label: 'All Work' },
  { key: 'projects', label: 'Projects' },
  { key: 'discovery', label: 'Discovery' },
  { key: 'roadmap', label: 'Roadmap' },
  { key: 'releases', label: 'Releases' },
  { key: 'insights', label: 'Insights' },
  { key: 'teams', label: 'Teams' },
  { key: 'docs', label: 'Docs' },
  { key: 'calendar', label: 'Calendar' },
  { key: 'settings', label: 'Settings' },
] as const;

export const PROJECT_SECTIONS = [
  { key: 'overview', label: 'Overview' },
  { key: 'work', label: 'Work' },
  { key: 'timeline', label: 'Timeline' },
  { key: 'scope', label: 'Scope' },
  { key: 'controls', label: 'Controls' },
  { key: 'results', label: 'Results' },
  { key: 'teams', label: 'Teams' },
  { key: 'docs', label: 'Docs' },
  { key: 'calendar', label: 'Calendar' },
] as const;

export const sectionBarClass = '-mx-1 mt-3 flex min-w-0 items-center gap-0.5 overflow-x-auto';

export function sectionTabClass(selected: boolean): string {
  const base =
    'inline-flex h-11 shrink-0 items-center border-b-2 px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 md:h-10';
  return selected
    ? `${base} border-foreground font-medium text-foreground`
    : `${base} border-transparent text-fg-2 hover:text-foreground`;
}
