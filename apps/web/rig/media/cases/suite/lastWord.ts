import { sentAway } from '../signals.ts';
import type { Case } from '../types.ts';
import { NOBODY } from '../wired.ts';

const REMOVED_TOLD = 'the removed client gets leave with PARTICIPANT_REMOVED and DISCONNECT before close';
const DUPLICATE_TOLD = 'the replaced client gets leave with DUPLICATE_IDENTITY and DISCONNECT before close';
const DELETED_TOLD = 'the client in a deleted room gets leave with ROOM_DELETED and DISCONNECT before close';
/** The leave has to arrive soon, and before the socket closes. */
const LEAVE_MS = 2000;
const LIST_MS = 3000;

export const lastWord: Case = {
  name: 'last-word',
  says: 'Removed, replaced, and deleted-room clients each get a leave message with reason and action before the socket closes.',
  people: [],
  seconds: 10,
  setup: NOBODY,
  broken: {
    what: 'the leave message for the removed client is dropped',
    fails: REMOVED_TOLD,
    event: (e) => (e.k === 'state' && e.who === 'ana' && e.name === 'signal.leave' ? null : e),
  },
  async run({ step, until, asks, wired, host }) {
    const listed = (identity: string) => async () =>
      (await host.people()).some((each) => each.identity === identity) ? [] : [`${identity} is not listed`];

    await step('ana joins', () => wired.join('ana').then(() => {}));
    await asks('the server lists ana', 'ana', LIST_MS, listed('ana'));
    await step('the host removes ana', () => host.remove('ana').then(() => {}));
    await until(REMOVED_TOLD, 'ana', LEAVE_MS, sentAway('ana', 'PARTICIPANT_REMOVED'));

    await step('cleo joins as sam', () => wired.join('cleo', {}, {}, 'sam').then(() => {}));
    await asks('the server lists sam', 'cleo', LIST_MS, listed('sam'));
    await step('dan joins as sam', () => wired.join('dan', {}, {}, 'sam').then(() => {}));
    await until(DUPLICATE_TOLD, 'cleo', LEAVE_MS, sentAway('cleo', 'DUPLICATE_IDENTITY'));

    await step('ben joins', () => wired.join('ben').then(() => {}));
    await asks('the server lists ben', 'ben', LIST_MS, listed('ben'));
    await step('the host deletes the room', () => host.deleteRoom().then(() => {}));
    await until(DELETED_TOLD, 'ben', LEAVE_MS, (seen) => [
      ...sentAway('ben', 'ROOM_DELETED')(seen),
      ...sentAway('dan', 'ROOM_DELETED')(seen),
    ]);
  },
};
