import type { OrgRole } from '../types/achilles';

/** The one label for an organization role. The Users table, the profile badge and the invite form all read it. */
export function orgRoleLabel(role: OrgRole): string {
  switch (role) {
    case 'owner':
      return 'Owner';
    case 'admin':
      return 'Admin';
    case 'member':
      return 'Member';
    case 'guest':
      return 'Guest';
  }
}
