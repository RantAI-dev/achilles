// Text typed on a sheet screen that is gone, kept in the app's own messages until it is copied or closed.
import { toast } from 'sonner';
import { registerStoreReset } from '../../../../store/resetRegistry';
import type { LostText } from '../screen/types';

let epoch = 0;
const shown = new Set<string | number>();

// Sign-out and a change of person: what one typed is not for the next.
registerStoreReset(() => {
  epoch += 1;
  for (const id of shown) toast.dismiss(id);
  shown.clear();
});

/** Taken when a screen opens, so that text of an earlier person is not shown. */
export const personEpoch = (): number => epoch;

export function keepLostText({ message, text }: LostText, openedIn: number): void {
  if (openedIn !== epoch) return;
  const id = toast(message, {
    description: <span className="block max-h-24 overflow-y-auto whitespace-pre-wrap break-all">{text}</span>,
    duration: Infinity,
    action: {
      label: 'Copy text',
      onClick: (event) => {
        // A copy that fails must not take the text with it.
        event.preventDefault();
        void navigator.clipboard?.writeText(text).then(
          () => toast.dismiss(id),
          () => {},
        );
      },
    },
  });
  shown.add(id);
}
