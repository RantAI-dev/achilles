import type { SelectOption } from '../ui/select';

/** One access role a person or a link may hold, as the server names it. */
export type ShareRole = 'viewer' | 'commenter' | 'editor';

const ROLE_RANK: Record<ShareRole, number> = { viewer: 0, commenter: 1, editor: 2 };

const ROLE_LABELS: Record<ShareRole, string> = {
  viewer: 'Viewer',
  commenter: 'Commenter',
  editor: 'Editor',
};

/**
 * The highest role the sharer may give: a grant never exceeds the sharer's own role, and an
 * owner counts as an editor (the server's `grant_ceiling` in `assets/sharing.rs`).
 */
export function shareCeiling(accessRole: string): ShareRole {
  if (accessRole === 'owner' || accessRole === 'editor') return 'editor';
  if (accessRole === 'commenter') return 'commenter';
  return 'viewer';
}

/** The role options up to the sharer's ceiling, lowest first. */
export function shareRoleOptions(ceiling: ShareRole): SelectOption<ShareRole>[] {
  return (Object.keys(ROLE_RANK) as ShareRole[])
    .filter((role) => ROLE_RANK[role] <= ROLE_RANK[ceiling])
    .map((role) => ({ value: role, label: ROLE_LABELS[role] }));
}

/** `role` lowered to the ceiling when it sits above it (a form's unchanged default). */
export function clampShareRole(role: ShareRole, ceiling: ShareRole): ShareRole {
  return ROLE_RANK[role] > ROLE_RANK[ceiling] ? ceiling : role;
}

/** Whether `role` ranks above the sharer's ceiling. */
export function isAboveCeiling(role: string, ceiling: ShareRole): boolean {
  const rank = ROLE_RANK[role as ShareRole];
  return rank !== undefined && rank > ROLE_RANK[ceiling];
}

/** The role as the dialog shows it; an unknown spelling is capitalized as it arrived. */
export function shareRoleLabel(role: string): string {
  return ROLE_LABELS[role as ShareRole] ?? role.charAt(0).toUpperCase() + role.slice(1);
}
