import type { AdminUserResponse } from '../../api/clients/adminUsers';

/**
 * The user and everyone who reports to them, directly or through others. Setting any of these as the
 * user's manager would close a loop, so the manager picker leaves them out.
 */
export function reportingLineIds(users: readonly AdminUserResponse[], userId: string): Set<string> {
  const reportsOf = new Map<string, string[]>();
  for (const u of users) {
    if (u.managerId) reportsOf.set(u.managerId, [...(reportsOf.get(u.managerId) ?? []), u.id]);
  }
  const found = new Set<string>([userId]);
  const queue = [userId];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const report of reportsOf.get(next) ?? []) {
      if (!found.has(report)) {
        found.add(report);
        queue.push(report);
      }
    }
  }
  return found;
}

/**
 * Members who may be a department head, a group member or a profile target: not a guest, not
 * deactivated. Invited members are included, as the server counts them.
 */
export function eligibleMembers(users: readonly AdminUserResponse[]): AdminUserResponse[] {
  return users
    .filter((u) => u.role !== 'guest' && u.status !== 'deactivated')
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}
