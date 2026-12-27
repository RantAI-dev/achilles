import { expected, type Name } from '../cast.ts';
import { arrives, leaks, told } from '../checks.ts';
import type { Case, Look } from '../types.ts';

const HOST = 'the host mutes ana';
const SILENT = 'nothing of ana is heard after the mute of the host';
const VIEWERS: readonly Name[] = ['ben', 'cleo'];
const sound = VIEWERS.flatMap((viewer) => expected(viewer, 'ana', ['microphone']));
const all = VIEWERS.flatMap((viewer) => expected(viewer, 'ana'));

const everyone = (people: readonly Name[], name: 'trackMuted' | 'trackUnmuted', source: string): Look => (seen) =>
  people.flatMap((who) => told(who, name, { person: 'ana', source })(seen));

export const mute: Case = {
  name: 'mute',
  says: 'A mute, by herself or by the host, is told to everyone and nothing comes after it.',
  people: ['ana', ...VIEWERS],
  seconds: 16,
  broken: {
    what: 'ana unmutes herself right after the host muted her',
    fails: SILENT,
    step: HOST,
    async instead({ host, tell }) {
      await host.mute('ana');
      await tell('ana', 'mute', { source: 'microphone', muted: false });
    },
  },
  async run({ step, enter, until, stays, tell, host }) {
    await step('three people join, ana sends', () => Promise.all([enter(['ana']), enter(VIEWERS, [])]).then(() => {}));
    await until('ana is seen and heard', 'ben', 5000, arrives(all));

    await step('ana mutes herself', async () => {
      await Promise.all((['camera', 'microphone'] as const).map((source) => tell('ana', 'mute', { source, muted: true })));
    });
    await until('everyone is told of the mute', 'ben', 2000, (seen) =>
      (['camera', 'microphone'] as const).flatMap((source) => everyone(VIEWERS, 'trackMuted', source)(seen)));
    await stays('nothing of ana comes after her own mute', 'ben', 3000, leaks(all));

    await step('ana unmutes herself', async () => {
      await Promise.all((['camera', 'microphone'] as const).map((source) => tell('ana', 'mute', { source, muted: false })));
    });
    await until('everyone is told that she is back', 'ben', 2000, (seen) =>
      (['camera', 'microphone'] as const).flatMap((source) => everyone(VIEWERS, 'trackUnmuted', source)(seen)));
    await until('ana is seen and heard again', 'ben', 5000, arrives(all));

    await step(HOST, () => host.mute('ana'));
    await until('everyone is told of the mute by the host, ana too', 'ben', 2000, everyone(['ana', ...VIEWERS], 'trackMuted', 'microphone'));
    await stays(SILENT, 'ben', 3000, leaks(sound));

    await step('ana unmutes herself after the host', () => tell('ana', 'mute', { source: 'microphone', muted: false }).then(() => {}));
    await until('ana is heard after she unmuted herself', 'ben', 5000, arrives(sound));
  },
};
