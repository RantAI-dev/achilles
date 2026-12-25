import { describe, expect, test } from 'bun:test';
import { lastWord } from '../suite/lastWord.ts';
import { metadataFromToken } from '../suite/metadataFromToken.ts';
import type { RigEvent } from '../../types.ts';
import { play, type Wrong } from './call.ts';

const drops = (which: (e: Extract<RigEvent, { k: 'state' }>) => boolean): Wrong => ({
  event: (e) => (e.k === 'state' && which(e) ? null : e),
});

describe('last-word', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(lastWord)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(lastWord, {}, true)).toMatchObject({ result: 'pass', check: lastWord.broken.fails });
  });

  test('fails when leave is missing for the replaced client', async () => {
    const out = await play(lastWord, drops((e) => e.who === 'cleo' && e.name === 'signal.leave'));
    expect(out.result).toBe('fail');
    expect(out.check).toBe('the replaced client gets leave with DUPLICATE_IDENTITY and DISCONNECT before close');
  });

  test('fails when close is missing after leave', async () => {
    const out = await play(lastWord, drops((e) => e.who === 'ben' && e.name === 'signal.closed'));
    expect(out.result).toBe('fail');
    expect(out.check).toBe('the client in a deleted room gets leave with ROOM_DELETED and DISCONNECT before close');
  });
});

describe('metadata-from-token', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(metadataFromToken)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(metadataFromToken, {}, true)).toMatchObject({ result: 'pass', check: metadataFromToken.broken.fails });
  });

  test('fails when attributes are missing from the join answer of a late joiner', async () => {
    const wrong: Wrong = {
      event: (e) => {
        if (e.k !== 'state' || e.who !== 'cleo' || e.name !== 'signal.join') return e;
        const others = ((e.detail?.otherParticipants ?? []) as Record<string, unknown>[]).map((p) =>
          p.identity === 'ben' ? { ...p, attributes: {} } : p);
        return { ...e, detail: { ...e.detail, otherParticipants: others } };
      },
    };
    const out = await play(metadataFromToken, wrong);
    expect(out.result).toBe('fail');
    expect(out.check).toBe('cleo sees ben with name, metadata and attributes in her join answer');
  });
});
