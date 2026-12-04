import type { FeatureKey } from '../../api/access';
import type { ContactsTab } from '../../store/types';

/** Whether a Contacts tab is accessible for the current role and capabilities. */
export function isContactsTabVisible(
  tab: ContactsTab,
  isGuest: boolean,
  canAccess: (key: FeatureKey) => boolean
): boolean {
  if (tab === 'org') return true;
  if (tab === 'teams' || tab === 'external') return !isGuest;
  if (tab === 'groups') return !isGuest && canAccess('contacts.groups');
  return canAccess('agents');
}

/** Falls back to `org` when the stored Contacts tab is hidden by role or feature gating. */
export function effectiveContactsTab(
  tab: ContactsTab,
  isGuest: boolean,
  canAccess: (key: FeatureKey) => boolean
): ContactsTab {
  return isContactsTabVisible(tab, isGuest, canAccess) ? tab : 'org';
}
