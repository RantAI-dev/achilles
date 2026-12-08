// What the Door 1 colleagues do with a ring, and the timing of it (docs/calendar-meetings.md "Calls").
// The people are named here and found by name in fixtures/users.json, because Alex Morgan, the default
// acting user, has direct messages with all three:
//   Jordan Lee   answers after PEER_REPLY_DELAY_MS (the default for everyone else).
//   Elena Rossi  declines, so the caller sees "Declined", then calls back.
//   Maya Patel   never answers, so the ring runs out after 30 s ("No answer"), then calls back.
import usersFixture from './fixtures/users.json';
import type { ConversationRecord } from './chatStore';
import type { DemoStore } from './store';

export type PeerBehaviour = 'answer' | 'decline' | 'no_answer';

/** A colleague answers or declines this long after the ring starts, so the caller sees it ringing. */
export const PEER_REPLY_DELAY_MS = 3_000;
/** A colleague who declined or missed calls the acting user back this long after the end of the ring. */
export const PEER_CALLBACK_DELAY_MS = 8_000;
/** The job runner's tick: the ring timeout and the reaper run once a second, as the server's runner does. */
export const PEER_TICK_MS = 1_000;

const NAMED_BEHAVIOUR: ReadonlyArray<readonly [string, PeerBehaviour]> = [
  ['Elena Rossi', 'decline'],
  ['Maya Patel', 'no_answer'],
];

const behaviourById = new Map<string, PeerBehaviour>();
for (const [name, behaviour] of NAMED_BEHAVIOUR) {
  const person = usersFixture.find((u) => u.name === name);
  if (person) behaviourById.set(person.id, behaviour);
}

/** What a fixture person does with a ring. Anyone not named answers. */
export function peerBehaviourOf(userId: string): PeerBehaviour {
  return behaviourById.get(userId) ?? 'answer';
}

/** The direct conversation of two people, or undefined. A callback is a call in that conversation. */
export function directConversationBetween(store: DemoStore, a: string, b: string): ConversationRecord | undefined {
  for (const conv of store.chat.conversations.values()) {
    if (conv.kind !== 'dm') continue;
    const ids = conv.members.map((m) => m.userId);
    if (ids.includes(a) && ids.includes(b)) return conv;
  }
  return undefined;
}
