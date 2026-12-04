import type { ExternalContact } from '../../../api/clients/contacts';
import type { UserProfile } from '../../../types/achilles';
import { syntheticUserProfile } from '../chatHelpers';

/** One row in the external member picker: own-org member or accepted contact. */
export interface ExternalPickerItem {
  userId: string;
  displayName: string;
  subtitle: string;
  isExternal: boolean;
}

/** Own-org non-guests first, then accepted contacts (PR3b external groups). */
export function buildExternalPicker(
  orgMembers: Array<{ id: string; name: string; role: string; email: string; orgRole: string }> | undefined,
  externals: ExternalContact[] | undefined,
  selfId: string
): ExternalPickerItem[] {
  const items: ExternalPickerItem[] = [];
  const seen = new Set<string>([selfId]);
  for (const u of orgMembers ?? []) {
    if (u.id === selfId) continue;
    if (u.orgRole === 'guest') continue;
    if (seen.has(u.id)) continue;
    seen.add(u.id);
    items.push({
      userId: u.id,
      displayName: u.name,
      subtitle: u.role ? `${u.role} · ${u.email}` : u.email,
      isExternal: false,
    });
  }
  for (const c of externals ?? []) {
    if (c.status !== 'accepted' || !c.contact) continue;
    const userId = c.contact.userId;
    if (!userId || seen.has(userId)) continue;
    seen.add(userId);
    items.push({
      userId,
      displayName: c.contact.displayName,
      subtitle: c.contact.organizationName || c.email,
      isExternal: true,
    });
  }
  return items;
}

/** Own-org rows keep their profile (title, department); a contact shows its organization. */
export function pickerItemProfile(
  item: ExternalPickerItem,
  users: readonly UserProfile[]
): UserProfile & { isExternal: boolean } {
  const own = item.isExternal ? undefined : users.find((u) => u.id === item.userId);
  if (own) return { ...own, isExternal: false };
  return { ...syntheticUserProfile(item.userId, item.displayName, item.subtitle), isExternal: item.isExternal };
}
