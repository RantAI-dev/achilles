import { expected } from '../cast.ts';
import { arrives, notTold, told } from '../checks.ts';
import { timed } from '../media.ts';
import type { Case, Look, Stage } from '../types.ts';

const RECORDS = 'a recorder joins, hidden';
const ON = 'ben is told that the call is recorded';
const FLAG = 'recordingStatusChanged';
/** Long enough for a server that collects the less urgent news of a room before it sends them. */
const BATCH_MS = 4000;
/** Long enough for a server that first has to miss the connection, and then waits for a return. */
const GONE_MS = 30_000;

/** The rights LiveKit gives its own recorder. It has to receive, or the server takes it for gone. */
const RECORDER = { canPublish: false, canPublishData: false, hidden: true, recorder: true };
const record = ({ join, room }: Stage) => join('ana', { room, ...RECORDER }).then(() => {});

/** What the client library of these people says when a page asks it. */
const says = ({ tell }: Stage, who: readonly ('ben' | 'cleo')[], wanted: boolean) => async (): Promise<string[]> =>
  (await Promise.all(who.map(async (each) => ({ each, on: (await tell(each, 'look', {})).recording }))))
    .flatMap(({ each, on }) => (on === wanted ? [] : [`${each} has ${on ? 'a' : 'no'} recording`]));

export const recording: Case = {
  name: 'recording-flag',
  says: 'Everyone knows whether the call is recorded: who is there, who comes late, who comes back, and after a recorder that dies.',
  people: ['ana', 'ben', 'cleo'],
  seconds: 75,
  broken: {
    what: 'the one who joins is hidden, and no recorder',
    fails: ON,
    step: RECORDS,
    instead: ({ join, room }) => join('ana', { room, ...RECORDER, recorder: false }).then(() => {}),
  },
  async run(stage) {
    const { step, enter, until, stays, asks, tell, waitFor, note, pageOf } = stage;
    await step('ben joins and sends', () => enter(['ben']));
    await asks('nothing is recorded', 'ben', 2000, says(stage, ['ben'], false));

    await step(RECORDS, () => record(stage));
    await until(ON, 'ben', BATCH_MS, timed(note, 'on', told('ben', FLAG, { value: 'true' })));
    await until('the recorder gets picture and sound', 'ana', 10_000, arrives(expected('ana', 'ben')));
    await stays('ben does not hear of the recorder itself', 'ben', BATCH_MS, notTold('ben', ['participantConnected']));

    await step('cleo joins late', () => enter(['cleo'], []));
    await asks('cleo finds the call recorded', 'cleo', 2000, says(stage, ['cleo'], true));

    await step('ben gets a new connection', async () => {
      await tell('ben', 'simulate', { scenario: 'full-reconnect' });
      await waitFor(15_000, (seen) => told('ben', 'reconnected')(seen).length === 0);
    });
    await until('ben is connected again', 'ben', 1000, told('ben', 'reconnected'));
    await asks('ben finds the call still recorded', 'ben', 2000, says(stage, ['ben', 'cleo'], true));
    await stays('nobody was told that it had stopped', 'ben', 2000, (seen) =>
      (['ben', 'cleo'] as const).flatMap((who) => notTold(who, [FLAG], { value: 'false' })(seen)));

    const off: Look = (seen) => (['ben', 'cleo'] as const).flatMap((who) => told(who, FLAG, { value: 'false' })(seen));
    await step('the recorder leaves', () => tell('ana', 'leave', {}).then(() => {}));
    await until('both are told that it is over', 'ben', BATCH_MS, timed(note, 'off', off));
    await asks('nothing is recorded any more', 'ben', BATCH_MS, says(stage, ['ben', 'cleo'], false));

    await step('the recorder joins again', () => record(stage));
    await until('both are told that it goes on', 'ben', BATCH_MS, (seen) =>
      (['ben', 'cleo'] as const).flatMap((who) => told(who, FLAG, { value: 'true' })(seen)));
    await until('the recorder gets picture and sound again', 'ana', 10_000, arrives(expected('ana', 'ben')));

    await step('the page of the recorder dies without a goodbye', async () => {
      await tell('ana', 'reload', {});
    });
    await until('both are told that the recorder is gone', 'ben', GONE_MS, timed(note, 'off after its death', off));
    await asks('nothing is recorded at the end', 'ben', GONE_MS, says(stage, ['ben', 'cleo'], false));
    await pageOf('ana');
  },
};
