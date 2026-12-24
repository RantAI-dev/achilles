// Text typed on the screen of a shared file that is gone, kept in one of the app's messages until it
// is copied or closed. One for all of them: the app shows few messages at once, and an older one hides.
// A change that was cut short has no text to copy, and its own message.
import { toast } from 'sonner';
import { registerStoreReset } from '../../../store/resetRegistry';

export const COULD_NOT_COPY = 'Could not copy. Select the text and copy it yourself.';

export interface LostText {
  /** What happened, as a notice of the editor would say it. */
  message: string;
  /** Empty when nothing was typed. */
  text: string;
}

interface Message {
  id: string;
  lost: LostText[];
  /** A copy of it failed. */
  failed: boolean;
}

const CUT_SHORT = 'cut-short';

let epoch = 0;
let count = 0;
/** The message that takes further texts while it is there. */
let latest: Message | null = null;

const isShown = ({ id }: Pick<Message, 'id'>): boolean => toast.getToasts().some((one) => one.id === id);

// Sign-out and a change of person: what one typed is not for the next.
registerStoreReset(() => {
  epoch += 1;
  if (latest) toast.dismiss(latest.id);
  if (isShown({ id: CUT_SHORT })) toast.dismiss(CUT_SHORT);
  latest = null;
});

/** Taken when a screen opens, so that text of an earlier person is not shown. */
export const personEpoch = (): number => epoch;

export function keepLostText(lost: LostText, openedIn: number): void {
  if (openedIn !== epoch) return;
  if (!lost.text) return void toast(lost.message, { id: CUT_SHORT, duration: Infinity });
  if (!latest || !isShown(latest)) latest = { id: `lost-text-${(count += 1)}`, lost: [], failed: false };
  latest.lost.push(lost);
  show(latest);
}

function show(message: Message): void {
  const { id, lost, failed } = message;
  const one = lost.length === 1;
  toast(one ? lost[0].message : `${lost.length} texts you typed were not saved.`, {
    id,
    description: (
      <>
        <span className="block max-h-24 select-text overflow-y-auto whitespace-pre-wrap break-all">
          {one
            ? lost[0].text
            : lost.map((each, index) => (
                <span key={index} className="block">
                  <span className="block font-medium">{each.message}</span>
                  {each.text}
                </span>
              ))}
        </span>
        {failed && <span className="block">{COULD_NOT_COPY}</span>}
      </>
    ),
    duration: Infinity,
    // A closed message stays listed while it leaves, and takes nothing more.
    onDismiss: () => {
      if (latest === message) latest = null;
    },
    action: {
      label: 'Copy text',
      onClick: (event) => {
        // A copy that fails must not take the text with it.
        event.preventDefault();
        void copy(message);
      },
    },
  });
}

async function copy(message: Message): Promise<void> {
  const copied = message.lost.length;
  try {
    await navigator.clipboard.writeText(message.lost.map((each) => each.text).join('\n'));
  } catch {
    message.failed = true;
    if (isShown(message)) show(message);
    return;
  }
  // One that came meanwhile is not copied yet.
  if (message.lost.length === copied) closeKeepingFocus(message.id);
}

/** Closes a message without letting the focus fall to the page. */
function closeKeepingFocus(id: string): void {
  const active = document.activeElement;
  // On leaving the messages, the focus goes back to where it came into them from.
  if (active instanceof HTMLElement && active.closest('[data-sonner-toaster]')) active.blur();
  toast.dismiss(id);
  if (document.activeElement && document.activeElement !== document.body) return;
  const main = document.querySelector('main');
  main?.setAttribute('tabindex', '-1');
  main?.focus({ preventScroll: true });
}
