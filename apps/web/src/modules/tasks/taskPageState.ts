import { createPhonePageFlag } from '../../lib/phonePageFlag';

/** Whether the phone shows a task full screen, so the shell hides its title bar and tab bar. */
const flag = createPhonePageFlag();

export const setTaskPageOpen = flag.set;
export const useTaskPageOpen = flag.useOpen;
