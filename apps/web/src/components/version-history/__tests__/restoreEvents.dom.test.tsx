// What the panel tells an open editor about its own restore: that the request left, and how it ended,
// also when the panel no longer shows that version.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { waitFor } from '@testing-library/react';
import { demoRuntime } from '../../../api/demoRuntime';
import type { TransportRequest } from '../../../api/http';
import {
  click,
  demoName,
  failure,
  held,
  is,
  LAUNCH_ID,
  LIST,
  mountPanel,
  press,
  RESTORE,
  row,
  rows,
  setViewport,
  type Mounted,
  type Script,
} from './panelHarness';

const originalMatchMedia = window.matchMedia;
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(async () => {
  document.head.appendChild(noMotion);
  setViewport('wide');
  await demoName('Dates agreed');
  await demoName('Budget signed off');
});
afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
  demoRuntime!.fetch.reset();
});

async function restore(script?: Script): Promise<Mounted> {
  const seen = mountPanel(LAUNCH_ID, script);
  await rows();
  await click(await row('Dates agreed'));
  await press('Restore this version');
  await press('Restore this version');
  return seen;
}

const ends = async (seen: Mounted, ...expected: Mounted['restoreEvents']) => {
  await waitFor(() => expect(seen.restoreEvents).toEqual(expected));
};

/** The answer a landed restore gives, scripted instead of asked of the demo door. */
const restoredAnswer = (req: { body?: unknown }) => ({
  generation: (req.body as { expectedGeneration: number }).expectedGeneration + 1,
  previousVersionId: null,
  version: null,
});

/** A list read after a restore landed behind a failed answer: the generation has moved. */
async function listAfterLanding(req: TransportRequest, pass: () => Promise<unknown>) {
  const done = (await pass()) as { generation: number };
  if (is(req, 'GET', LIST)) done.generation += 1;
  return done;
}

describe('the events of a restore', () => {
  it('starts before the request and ends with the new generation', async () => {
    const answer = held();
    const seen = await restore(async (req, pass) => {
      if (is(req, 'POST', RESTORE)) {
        await answer.gate;
        return restoredAnswer(req);
      }
      return pass();
    });
    await ends(seen, 'started');
    await answer.release();
    await ends(seen, 'started', { kind: 'restored', generation: 2 });
  });

  it.each([
    ['the panel is closed', () => press('Close dialog')],
    ['another version is chosen', async () => click(await row('Budget signed off'))],
  ] as const)('still ends when %s before the answer', async (_name, leave) => {
    const answer = held();
    const seen = await restore(async (req, pass) => {
      if (is(req, 'POST', RESTORE)) {
        await answer.gate;
        return restoredAnswer(req);
      }
      return pass();
    });
    await leave();
    await answer.release();
    await ends(seen, 'started', { kind: 'restored', generation: 2 });
  });

  it.each([403, 404, 409])('%i ends it as failed', async (status) => {
    const seen = await restore((req, pass) => (is(req, 'POST', RESTORE) ? Promise.reject(failure(status)) : pass()));
    await ends(seen, 'started', { kind: 'failed' });
  });

  it('an answer that may have landed ends with the generation of the list', async () => {
    let landed = false;
    const seen = await restore(async (req, pass) => {
      if (is(req, 'POST', RESTORE)) {
        landed = true;
        throw failure(503);
      }
      return landed ? listAfterLanding(req, pass) : pass();
    });
    await ends(seen, 'started', { kind: 'unclear', generation: 2 });
  });

  it('reads that list also when the panel was closed', async () => {
    const answer = held();
    let landed = false;
    const seen = await restore(async (req, pass) => {
      if (!is(req, 'POST', RESTORE)) return landed ? listAfterLanding(req, pass) : pass();
      await answer.gate;
      landed = true;
      throw failure(0);
    });
    await press('Close dialog');
    await answer.release();
    await ends(seen, 'started', { kind: 'unclear', generation: 2 });
  });

  it('names no generation when the list cannot be read either', async () => {
    let dead = false;
    const seen = await restore((req, pass) => {
      if (is(req, 'POST', RESTORE)) dead = true;
      return dead && (is(req, 'POST', RESTORE) || is(req, 'GET', LIST)) ? Promise.reject(failure(503)) : pass();
    });
    await ends(seen, 'started', { kind: 'unclear', generation: null });
  });
});
