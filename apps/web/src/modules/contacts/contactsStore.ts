import { create } from 'zustand';
import { registerStoreReset } from '../../store/resetRegistry';

/**
 * Contacts-only view state. The shell's `contactsTab` says which kind of list is open (people, a team,
 * a group, external contacts, agents); this store says which department, team or group, and whose
 * profile sits beside the list. Departments and groups come from the API hooks, not from the shell.
 */
interface ContactsState {
  /** The department the people list is narrowed to; null lists everyone. */
  selectedDepartmentId: string | null;
  selectedTeamId: string | null;
  /** The People Teams directory (all teams with context counts), rather than one team's members. */
  teamsDirectory: boolean;
  selectedGroupId: string | null;
  /** The person whose profile is open beside the list. */
  profileId: string | null;
  /** The department chart replaces the people list while this is on. */
  chartOpen: boolean;
  setSelectedDepartmentId: (id: string | null) => void;
  setSelectedTeamId: (id: string | null) => void;
  setSelectedGroupId: (id: string | null) => void;
  setProfileId: (id: string | null) => void;
  setChartOpen: (open: boolean) => void;
}

const INITIAL = {
  selectedDepartmentId: null,
  selectedTeamId: null,
  teamsDirectory: false,
  selectedGroupId: null,
  profileId: null,
  chartOpen: false,
};

export const useContactsStore = create<ContactsState>((set) => ({
  ...INITIAL,
  setSelectedDepartmentId: (id) => set({ selectedDepartmentId: id }),
  setSelectedTeamId: (id) => set({ selectedTeamId: id }),
  setSelectedGroupId: (id) => set({ selectedGroupId: id }),
  setProfileId: (id) => set({ profileId: id }),
  setChartOpen: (open) => set({ chartOpen: open }),
}));

registerStoreReset(() => useContactsStore.setState(INITIAL));
