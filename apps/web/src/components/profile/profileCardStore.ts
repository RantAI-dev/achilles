import { create } from 'zustand';
import { registerStoreReset } from '../../store/resetRegistry';

/**
 * Which person's profile card is open, and the element it points at. Any module opens the card
 * through `useProfileCard().open(userId, anchor)` or `<ProfileCardTrigger>`; `ProfileCardHost`, mounted
 * once in the shell, renders it. A null anchor centres the card.
 */
interface ProfileCardState {
  userId: string | null;
  anchor: HTMLElement | null;
  open: (userId: string, anchor?: HTMLElement | null) => void;
  close: () => void;
}

export const useProfileCardStore = create<ProfileCardState>((set) => ({
  userId: null,
  anchor: null,
  open: (userId, anchor = null) => set({ userId, anchor }),
  close: () => set({ userId: null, anchor: null }),
}));

registerStoreReset(() => useProfileCardStore.getState().close());

/** The public API for other modules (chat included): open or close a person's profile card. */
export function useProfileCard(): { open: (userId: string, anchor?: HTMLElement | null) => void; close: () => void } {
  const open = useProfileCardStore((s) => s.open);
  const close = useProfileCardStore((s) => s.close);
  return { open, close };
}
