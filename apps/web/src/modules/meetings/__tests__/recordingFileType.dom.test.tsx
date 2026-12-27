import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resolveRecordingPlaybackSrc } from '../../../api/clients/meetingRecordings';
import { setupMeetingPageEnvironment, teardownMeetingPageEnvironment } from './meetingPageHarness';
import {
  captureAnchorClicks,
  createFakeServer,
  makeRecording,
  renderWithProviders,
  stubObjectUrls,
} from './recordingListPlayerHarness';

beforeEach(setupMeetingPageEnvironment);
afterEach(() => {
  cleanup();
  teardownMeetingPageEnvironment();
});

describe('the kind of file a recording is', () => {
  for (const [contentType, extension] of [
    ['video/webm', 'webm'],
    ['video/mp4', 'mp4'],
  ]) {
    it(`names and types the download of a ${extension} recording by it`, async () => {
      const clicks = captureAnchorClicks();
      const urls = stubObjectUrls();
      const create = URL.createObjectURL;
      const types: string[] = [];
      URL.createObjectURL = (blob: Blob | MediaSource) => {
        types.push((blob as Blob).type);
        return create(blob);
      };
      try {
        const server = createFakeServer([makeRecording({ id: 'rec-planning', contentType })]);
        server.useDemoUrls = true;
        renderWithProviders({ server, isHost: true });
        const row = (await screen.findByText('Ready')).closest('li')!;
        fireEvent.click(within(row).getByRole('button', { name: 'Download' }));
        await waitFor(() => expect(clicks.clicked).toHaveLength(1));
        expect(clicks.clicked[0].download).toBe(`meeting-recording-rec-planning.${extension}`);
        expect(types).toEqual([contentType]);
      } finally {
        clicks.restore();
        urls.restore();
      }
    }, 20000);

    it(`plays a demo ${extension} recording with its type`, async () => {
      const urls = stubObjectUrls();
      const create = URL.createObjectURL;
      const types: string[] = [];
      URL.createObjectURL = (blob: Blob | MediaSource) => {
        types.push((blob as Blob).type);
        return create(blob);
      };
      try {
        const bytes = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        const playing = await resolveRecordingPlaybackSrc(
          bytes,
          'https://blobs.demo.invalid/rec-planning',
          undefined,
          contentType
        );
        playing.revoke();
        expect(types).toEqual([contentType]);
      } finally {
        urls.restore();
      }
    });
  }
});
