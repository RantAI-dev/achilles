import type { AdminUserResponse } from '../../api/clients/adminUsers';

/**
 * Members who may be a department head, a group member or a profile target: not a guest, not
 * deactivated. Invited members are included, as the server counts them.
 */
export function eligibleMembers(users: readonly AdminUserResponse[]): AdminUserResponse[] {
  return users
    .filter((u) => u.role !== 'guest' && u.status !== 'deactivated')
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}
