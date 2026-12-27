// The browser's own question before the page closes, only while unsent text would be lost with it.
import type { DocSessions } from './sessions';

type Watched = Pick<DocSessions, 'subscribe' | 'needsLeaveQuestion' | 'allStored'>;

export function askBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  // Browsers before Chrome 119 read only this.
  event.returnValue = '';
}

export function askBeforeLosingText(sessions: Watched, page?: Window): void {
  const target = page ?? (typeof window === 'undefined' ? null : window);
  if (!target) return;
  let listening = false;
  // A listener that stays keeps the page out of the back/forward cache.
  const follow = () => {
    const lost = sessions.needsLeaveQuestion() && !sessions.allStored();
    if (lost === listening) return;
    listening = lost;
    if (lost) target.addEventListener('beforeunload', askBeforeUnload);
    else target.removeEventListener('beforeunload', askBeforeUnload);
  };
  sessions.subscribe(follow);
  follow();
}
