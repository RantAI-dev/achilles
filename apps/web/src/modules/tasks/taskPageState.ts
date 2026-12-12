import { createFlagStore } from '../../lib/flagStore';

/** Whether the phone shows a task full screen, so the shell hides its title bar and tab bar. */
const page = createFlagStore();

export const setTaskPageOpen = page.set;
export const useTaskPageOpen = page.use;
