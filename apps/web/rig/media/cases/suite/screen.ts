import { expected } from '../cast.ts';
import { arrives, mixedUp, onceEach } from '../checks.ts';
import type { Case } from '../types.ts';

const SHARE = 'ana shares her screen with sound';
const ARRIVES = 'the screen and its sound arrive';
const VIEWERS = ['ben', 'cleo'] as const;
const all = VIEWERS.flatMap((viewer) => expected(viewer, 'ana', ['camera', 'microphone', 'screen_share', 'screen_share_audio']));
const screen = all.filter(({ source }) => source.startsWith('screen'));

export const screenShare: Case = {
  name: 'screen-share',
  says: 'A shared screen and its sound arrive as such, next to camera and microphone.',
  people: ['ana', ...VIEWERS],
  seconds: 10,
  broken: {
    what: 'the screen is shared without its sound',
    fails: ARRIVES,
    step: SHARE,
    instead: ({ tell }) => tell('ana', 'publish', { source: 'screen_share', person: 1 }).then(() => {}),
  },
  async run({ step, enter, until, stays, tell }) {
    await step('three people join, ana sends', () => Promise.all([enter(['ana']), enter(VIEWERS, [])]).then(() => {}));
    await step(SHARE, async () => {
      await Promise.all((['screen_share', 'screen_share_audio'] as const).map((source) => tell('ana', 'publish', { source, person: 1 })));
    });
    await until(ARRIVES, 'ben', 5000, arrives(screen));
    await until('they come once, under their own source', 'ben', 5000, onceEach(screen));
    await until('camera and microphone go on', 'ben', 5000, arrives(all));
    await stays('no track carries what belongs to another', 'ben', 3000, mixedUp(all));
  },
};
