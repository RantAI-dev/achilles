// The contact pair state the call rules read (docs/calendar-meetings.md "Cross-org calls"). These mirror the
// server's pair_contact_accepted and pair_blocked (closers.rs) and the blocked_peers query of start.rs.
import type { PersonKey } from './callsStore';
import type { DemoStore, ExternalContactRecord } from './store';

/** The contact row that `from` holds for `to`. */
function holds(row: ExternalContactRecord, from: PersonKey, to: PersonKey): boolean {
  return (
    row.orgId === from.orgId &&
    row.userId === from.userId &&
    row.contactOrgId === to.orgId &&
    row.contactUserId === to.userId
  );
}

export function samePerson(x: PersonKey, y: PersonKey): boolean {
  return x.orgId === y.orgId && x.userId === y.userId;
}

/** True when both sides hold an accepted contact row for the other. */
export function pairAccepted(store: DemoStore, a: PersonKey, b: PersonKey): boolean {
  const accepted = (from: PersonKey, to: PersonKey) =>
    store.externalContacts.some((c) => c.status === 'accepted' && holds(c, from, to));
  return accepted(a, b) && accepted(b, a);
}

/** True when either side has blocked the other. */
export function pairBlocked(store: DemoStore, a: PersonKey, b: PersonKey): boolean {
  return store.externalContacts.some((c) => c.status === 'blocked' && (holds(c, a, b) || holds(c, b, a)));
}

/** The `orgId/userId` keys of everyone the caller has blocked or who has blocked the caller. */
export function blockedPeerKeys(store: DemoStore, caller: PersonKey): Set<string> {
  const keys = new Set<string>();
  for (const c of store.externalContacts) {
    if (c.status !== 'blocked' || c.contactOrgId === null || c.contactUserId === null) continue;
    if (holds(c, caller, { orgId: c.contactOrgId, userId: c.contactUserId })) {
      keys.add(`${c.contactOrgId}/${c.contactUserId}`);
    } else if (c.contactOrgId === caller.orgId && c.contactUserId === caller.userId) {
      keys.add(`${c.orgId}/${c.userId}`);
    }
  }
  return keys;
}
