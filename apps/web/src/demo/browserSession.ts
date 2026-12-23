// Who the browser demo acts as. It has no cookie, so `epoch` stands for the session's identity.

export interface BrowserPerson {
  userId: string;
  orgId: string;
}

export interface BrowserSessionState {
  enabled: boolean;
  /** Writing it is a sign-in, a sign-out or a change of person. */
  current: BrowserPerson | null;
  /** Rises at every write of `current`, so what was issued before stays ended. */
  readonly epoch: number;
}

export function createBrowserSession(enabled: boolean, person: BrowserPerson | null): BrowserSessionState {
  let current = person;
  let epoch = 0;
  return {
    enabled,
    get current() {
      return current;
    },
    set current(next) {
      current = next;
      epoch += 1;
    },
    get epoch() {
      return epoch;
    },
  };
}

/** Choosing the one who is already acting is no change, and ends nothing. */
export function actAs(session: BrowserSessionState, person: BrowserPerson | null): void {
  if (session.current?.userId === person?.userId && session.current?.orgId === person?.orgId) return;
  session.current = person;
}
