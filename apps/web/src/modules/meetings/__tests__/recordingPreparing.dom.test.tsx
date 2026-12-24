import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { preparingRefetchInterval } from '../../../api/queries/useMeetingRecordings';
import { setupMeetingPageEnvironment, teardownMeetingPageEnvironment } from './meetingPageHarness';
import { createFakeServer, makeRecording, renderWithProviders } from './recordingListPlayerHarness';

beforeEach(setupMeetingPageEnvironment);
afterEach(() => {
  cleanup();
  teardownMeetingPageEnvironment();
});

const PROCESSING = { status: 'processing', durationSeconds: null, sizeBytes: null } as const;
/** A recording that is being put together is the only processing one that can be deleted. */
const PREPARING = { ...PROCESSING, isDeletable: true } as const;
const PEOPLE = 'Some people are missing from this recording.';
const PICTURES = 'Some pictures are missing from this recording.';

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

async function rows(recordings: ReturnType<typeof makeRecording>[], isHost: boolean) {
  const { view } = renderWithProviders({ server: createFakeServer(recordings, 10), isHost });
  await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(recordings.length));
  return [...view.container.querySelectorAll('li')];
}

const has = (row: HTMLElement, text: string) => within(row).queryByText(text) !== null;
const hasDelete = (row: HTMLElement) => within(row).queryByRole('button', { name: 'Delete' }) !== null;

describe('a recording that is being prepared', () => {
  for (const isHost of [true, false]) {
    it(`says when it is ready, or that it takes longer (${isHost ? 'host' : 'guest'})`, async () => {
      const [timed, soon, minuteLater, delayed, untimed] = await rows(
        [
          makeRecording({ id: 'rec-timed', ...PREPARING, expectedReadyAt: inMinutes(25) }),
          makeRecording({ id: 'rec-soon', ...PREPARING, expectedReadyAt: inMinutes(0) }),
          // The server names the time in steps of 5 minutes and moves it on, so the text does not count down.
          makeRecording({ id: 'rec-minute-later', ...PREPARING, expectedReadyAt: inMinutes(24) }),
          makeRecording({ id: 'rec-late', ...PREPARING, isDelayed: true, expectedReadyAt: inMinutes(60) }),
          makeRecording({ id: 'rec-untimed', ...PREPARING }),
        ],
        isHost
      );
      expect(has(timed, 'Preparing, ready in about 25 minutes')).toBe(true);
      expect(has(soon, 'Preparing, ready in about 5 minutes')).toBe(true);
      expect(has(minuteLater, 'Preparing, ready in about 25 minutes')).toBe(true);
      expect(has(delayed, 'Preparing takes longer than usual')).toBe(true);
      expect(has(untimed, 'Preparing...')).toBe(true);
      for (const row of [timed, soon, minuteLater, delayed, untimed]) expect(hasDelete(row)).toBe(isHost);
    }, 20000);
  }

  it('keeps the old words for a processing row that is not being prepared', async () => {
    const [processing] = await rows([makeRecording({ ...PROCESSING, isDeletable: false })], true);
    expect(has(processing, 'Processing...')).toBe(true);
    expect(hasDelete(processing)).toBe(false);
  }, 20000);

  it('still says it takes longer while the finished file is checked', async () => {
    const [checked] = await rows([makeRecording({ ...PROCESSING, isDeletable: false, isDelayed: true })], true);
    expect(has(checked, 'Preparing takes longer than usual')).toBe(true);
  }, 20000);
});

describe('a recording with parts missing', () => {
  for (const isHost of [true, false]) {
    it(`says so in one sentence for people and one for pictures (${isHost ? 'host' : 'guest'})`, async () => {
      const [people, pictures, both, none, failed] = await rows(
        [
          makeRecording({ id: 'rec-people', hasMissingPeople: true }),
          makeRecording({ id: 'rec-pictures', ...PREPARING, hasMissingPictures: true }),
          makeRecording({ id: 'rec-both', hasMissingPeople: true, hasMissingPictures: true }),
          makeRecording({ id: 'rec-none' }),
          makeRecording({ id: 'rec-failed', status: 'failed', hasMissingPeople: true, hasMissingPictures: true }),
        ],
        isHost
      );
      expect([has(people, PEOPLE), has(people, PICTURES)]).toEqual([true, false]);
      expect([has(pictures, PEOPLE), has(pictures, PICTURES)]).toEqual([false, true]);
      expect([has(both, PEOPLE), has(both, PICTURES)]).toEqual([true, true]);
      expect([has(none, PEOPLE), has(none, PICTURES)]).toEqual([false, false]);
      expect([has(failed, PEOPLE), has(failed, PICTURES)]).toEqual([false, false]);
      expect(screen.queryByText(/agree|consent/i) === null).toBe(true);
    }, 20000);
  }
});

describe('the list while a recording is prepared', () => {
  const page = (...data: ReturnType<typeof makeRecording>[]) => ({
    pages: [{ data, nextCursor: null }],
    pageParams: [undefined],
  });

  it('is asked again every minute, and only then', () => {
    expect(preparingRefetchInterval(page(makeRecording({ ...PREPARING })))).toBe(60_000);
    expect(preparingRefetchInterval(page(makeRecording({ ...PROCESSING, isDelayed: true })))).toBe(60_000);
    expect(preparingRefetchInterval(page(makeRecording(), makeRecording({ ...PROCESSING, isDeletable: false })))).toBe(
      false
    );
    expect(preparingRefetchInterval(undefined)).toBe(false);
  });
});
