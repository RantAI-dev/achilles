import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup } from '@testing-library/react';
import type { FetchLike } from '../http';
import { triggerFileDownload } from '../clients/fileDownload';
import { triggerRecordingDownload } from '../clients/meetingRecordings';

const realCreate = URL.createObjectURL;
const realRevoke = URL.revokeObjectURL;
const realCreateElement = document.createElement.bind(document);

const savedBlobs: Blob[] = [];
const clicks: { href: string; download: string }[] = [];

function stubDom(): void {
  savedBlobs.length = 0;
  clicks.length = 0;
  URL.createObjectURL = ((blob: Blob | MediaSource) => {
    savedBlobs.push(blob as Blob);
    return 'blob:fake-object-url';
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;
  document.createElement = ((tagName: string) => {
    const el = realCreateElement(tagName);
    if (tagName.toLowerCase() === 'a') {
      const anchor = el as HTMLAnchorElement;
      anchor.click = () => {
        clicks.push({ href: anchor.href, download: anchor.download });
      };
    }
    return el;
  }) as typeof document.createElement;
}

afterEach(() => {
  cleanup();
  URL.createObjectURL = realCreate;
  URL.revokeObjectURL = realRevoke;
  document.createElement = realCreateElement;
});

const bytesFetch: FetchLike = () => Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));

describe('triggerFileDownload', () => {
  it('types a generic download Blob as application/octet-stream even when a type is passed', async () => {
    stubDom();
    await triggerFileDownload(bytesFetch, 'https://blobs.demo.invalid/page.html', 'page.html', 'text/html');
    expect(savedBlobs).toHaveLength(1);
    expect(savedBlobs[0].type).toBe('application/octet-stream');
    expect(clicks).toEqual([{ href: 'blob:fake-object-url', download: 'page.html' }]);
  });

  it('keeps video/mp4 for a recording download', async () => {
    stubDom();
    await triggerRecordingDownload(bytesFetch, 'https://blobs.demo.invalid/meeting.mp4', 'meeting.mp4');
    expect(savedBlobs).toHaveLength(1);
    expect(savedBlobs[0].type).toBe('video/mp4');
    expect(clicks[0].download).toBe('meeting.mp4');
  });
});
