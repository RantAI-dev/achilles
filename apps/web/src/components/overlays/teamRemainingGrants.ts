import { formatMutationError } from '../../api/errors';
import {
  remainingGrantsTargetsForTeam,
  type RemainingGrantsSpace,
  type RemainingGrantsTarget,
} from './RemainingDirectGrantsDialog';

/**
 * Removes members one by one and stops at the first failure. Who is already gone is
 * returned either way, so the caller can still offer the grants cleanup for them next
 * to the error for the one that failed.
 */
export async function removeMembersStoppingAtFailure(
  userIds: readonly string[],
  remove: (userId: string) => Promise<unknown>,
): Promise<{ removedIds: string[]; failureText: string | null }> {
  const removedIds: string[] = [];
  for (const userId of userIds) {
    try {
      await remove(userId);
      removedIds.push(userId);
    } catch (err) {
      return { removedIds, failureText: formatMutationError(err) };
    }
  }
  return { removedIds, failureText: null };
}

export type TeamGrantsCheck =
  | { kind: 'targets'; targets: RemainingGrantsTarget[] }
  | { kind: 'none' }
  | { kind: 'unchecked'; message: string };

const UNCHECKED_MESSAGE =
  'The remaining direct grants could not be checked because the Spaces could not be loaded.';

/**
 * After team members were removed: build the grants-cleanup targets from the team
 * Spaces the caller manages, read fresh. When they cannot be read, say so instead of
 * judging from an old list. Managing none of the team Spaces is `none`: no list and no error.
 */
export async function checkRemainingGrantsAfterTeamSave(args: {
  teamId: string;
  removedUserIds: readonly string[];
  readSpaces: () => Promise<readonly RemainingGrantsSpace[] | undefined>;
  nameOf: (userId: string) => string | undefined;
  failureText: string | null;
}): Promise<TeamGrantsCheck> {
  const spaces = await args.readSpaces();
  if (!spaces) {
    return {
      kind: 'unchecked',
      message: args.failureText ? `${args.failureText} ${UNCHECKED_MESSAGE}` : UNCHECKED_MESSAGE,
    };
  }
  const targets = remainingGrantsTargetsForTeam(
    args.teamId,
    args.removedUserIds,
    spaces,
    args.nameOf,
  );
  return targets ? { kind: 'targets', targets } : { kind: 'none' };
}
