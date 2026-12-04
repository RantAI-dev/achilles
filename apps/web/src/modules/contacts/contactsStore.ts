import { create } from 'zustand';
import { registerStoreReset } from '../../store/resetRegistry';

/** Contacts-only view state. Departments and groups come from the API hooks, not from the shell store. */
interface ContactsState {
  selectedDepartmentId: string | null;
  setSelectedDepartmentId: (id: string | null) => void;
}

export const useContactsStore = create<ContactsState>((set) => ({
  selectedDepartmentId: null,
  setSelectedDepartmentId: (id) => set({ selectedDepartmentId: id }),
}));

registerStoreReset(() => useContactsStore.getState().setSelectedDepartmentId(null));
