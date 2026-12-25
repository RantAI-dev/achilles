import { describe, expect, test } from 'bun:test';
import { leftWhileAway } from '../suite/leftWhileAway.ts';
import { resumeFirstWord } from '../suite/resumeFirstWord.ts';
import { play, type Wrong } from './call.ts';

const failed = async (which: typeof resumeFirstWord, wrong: Wrong) => {
  const { result, check, came } = await play(which, wrong);
  return { result, check, came };
};

describe('resume-first-word', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(resumeFirstWord)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(resumeFirstWord, {}, true)).toMatchObject({ result: 'pass', check: resumeFirstWord.broken.fails });
  });

  test('fails when an update comes before ReconnectResponse', async () => {
    const out = await failed(resumeFirstWord, { updateBeforeReconnect: true });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('the first message on the resumed connection is ReconnectResponse');
  });

  test('fails when updates are duplicated after resume', async () => {
    const out = await failed(resumeFirstWord, { duplicateUpdatesOnResume: true });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('the mute, metadata change and new person follow it, each once, with the newest state last');
  });
});

describe('left-while-away', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(leftWhileAway)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(leftWhileAway, {}, true)).toMatchObject({ result: 'pass', check: leftWhileAway.broken.fails });
  });

  test('fails when the departure update is lost while away', async () => {
    const out = await failed(leftWhileAway, { losesLeaveWhileAway: true });
    expect(out.result).toBe('fail');
    expect(out.check).toBe(leftWhileAway.broken.fails);
  });
});
