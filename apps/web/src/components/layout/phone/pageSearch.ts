import { openMailSearch, useMailSearchOpen } from '../../../modules/mail/mailSearchState';
import type { ModuleId } from '../../../types/achilles';

/** Pages the Search button at the top searches itself, as in Gmail. Elsewhere it opens the app-wide search. */
export const PAGE_SEARCH: Partial<Record<ModuleId, { label: string; open: () => void }>> = {
  mail: { label: 'Search mail', open: openMailSearch },
};

export function usePageSearchOpen(): boolean {
  return useMailSearchOpen();
}
