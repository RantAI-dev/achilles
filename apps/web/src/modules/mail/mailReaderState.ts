import { createPhonePageFlag } from '../../lib/phonePageFlag';

/**
 * Whether the phone shows an email full screen. Desktop always shows the list and the reading pane
 * side by side; a phone shows one at a time, and the shell hides its tab bar while an email is open.
 */
const flag = createPhonePageFlag();

export const setMailReaderOpen = flag.set;
export const useMailReaderOpen = flag.useOpen;
