// W1-8b contract; slice S2 implements it (plan decision 14).
import type { components } from '../api/schema.gen';
import type { Team, UserProfile } from '../types/achilles';

type DirectoryEntry = components['schemas']['DirectoryEntryResponse'];
type TeamResponse = components['schemas']['TeamResponse'];

/** Context users updated from the directory: known ids keep their demo-only fields; new ids are appended. */
export function mergeDirectoryUsers(prev: UserProfile[], entries: DirectoryEntry[]): UserProfile[] {
  throw new Error(`mergeDirectoryUsers is not implemented yet (${prev.length}, ${entries.length})`);
}

/** Context teams replaced by the API list; members come from the lead and the directory's `teamIds`. */
export function mergeDirectoryTeams(
  prev: Team[],
  teams: TeamResponse[],
  entries: DirectoryEntry[],
  spaces: ReadonlyArray<{ id: string; teamId?: string | null }> = [],
): Team[] {
  throw new Error(`mergeDirectoryTeams is not implemented yet (${prev.length}, ${teams.length}, ${entries.length}, ${spaces.length})`);
}
