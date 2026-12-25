import { joinAnswerOf, newsOf, type ToldPerson } from '../signals.ts';
import type { Case, Look } from '../types.ts';
import { NOBODY } from '../wired.ts';

const ANNOUNCED = 'ana is told about ben with name, metadata and attributes';
const LATE_JOINER = 'cleo sees ben with name, metadata and attributes in her join answer';
const JOIN_MS = 3000;
/** A server may gather the news of who has no media yet and send them every 3 s, so one beat more is allowed. */
const NEWS_MS = 6000;

const NAME = 'Ben Example';
const METADATA = 'role=reviewer';
const ATTRIBUTES: Record<string, string> = { team: 'core', region: 'id' };

function matchesClaims(person: ToldPerson | undefined): string[] {
  if (!person) return ['ben was not found'];
  const problems: string[] = [];
  if (person.name !== NAME) problems.push(`name is ${JSON.stringify(person.name)}, not ${JSON.stringify(NAME)}`);
  if (person.metadata !== METADATA) problems.push(`metadata is ${JSON.stringify(person.metadata)}, not ${JSON.stringify(METADATA)}`);
  const attrs = person.attributes ?? {};
  for (const [key, value] of Object.entries(ATTRIBUTES)) {
    if (attrs[key] !== value) problems.push(`attribute ${key} is ${JSON.stringify(attrs[key])}, not ${JSON.stringify(value)}`);
  }
  return problems;
}

const anaHeard: Look = (seen) => {
  const updates = newsOf(seen, 'ana', 'ben');
  return updates.length === 0 ? ['ana got no update about ben'] : matchesClaims(updates.at(-1));
};

const cleoSaw: Look = (seen) => {
  const ben = joinAnswerOf(seen, 'cleo')?.otherParticipants.find(({ identity }) => identity === 'ben');
  // What cleo is told later must not take it back.
  return matchesClaims(newsOf(seen, 'cleo', 'ben').at(-1) ?? ben);
};

export const metadataFromToken: Case = {
  name: 'metadata-from-token',
  says: 'A participant whose token carries name, metadata and attributes is announced with all three even without publishing.',
  people: [],
  seconds: 14,
  setup: NOBODY,
  broken: {
    what: 'metadata is missing from ben update to ana',
    fails: ANNOUNCED,
    event: (e) => {
      if (e.k !== 'state' || e.who !== 'ana' || e.name !== 'signal.update') return e;
      const participants = ((e.detail?.participants ?? []) as ToldPerson[]).map((p) =>
        p.identity === 'ben' ? { ...p, metadata: '' } : p);
      return { ...e, detail: { ...e.detail, participants } };
    },
  },
  async run({ step, until, lasts, wired }) {
    await step('ana joins without a browser', () => wired.join('ana').then(() => {}));
    await step('ben joins with name, metadata and attributes and publishes nothing', () =>
      wired.join('ben', {}, {}, 'ben', { name: NAME, metadata: METADATA, attributes: ATTRIBUTES }).then(() => {}));
    await until(ANNOUNCED, 'ana', NEWS_MS, anaHeard);
    await lasts(ANNOUNCED, 'ana', 3000, anaHeard);
    await step('cleo joins later without a browser', () => wired.join('cleo').then(() => {}));
    await until(LATE_JOINER, 'cleo', JOIN_MS, cleoSaw);
    await lasts(LATE_JOINER, 'cleo', 3000, cleoSaw);
  },
};
