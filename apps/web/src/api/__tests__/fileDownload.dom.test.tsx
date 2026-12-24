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
/** Where each click sends the browser: '' is the page itself. */
const targets: { target: string; rel: string; referrer: string }[] = [];

function stubDom(): void {
  savedBlobs.length = 0;
  clicks.length = 0;
  targets.length = 0;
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
        targets.push({ target: anchor.target, rel: anchor.rel, referrer: anchor.referrerPolicy });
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
  it('types a generic download Blob as application/octet-stream', async () => {
    stubDom();
    await triggerFileDownload(bytesFetch, 'https://blobs.demo.invalid/page.html', 'page.html');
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

describe('a link to a store on another origin', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'userActivation');
    document.querySelector('iframe')?.remove();
  });

  it('opens outside the page, which an `inline` answer would otherwise replace', async () => {
    stubDom();
    // The first press is in a browser that does not say how old a press is.
    await triggerFileDownload(bytesFetch, 'https://store.test/meeting.mp4', 'meeting.mp4');
    Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive: true } });
    await triggerFileDownload(bytesFetch, 'https://store.test/meeting.mp4', 'meeting.mp4');
    const click = { href: 'https://store.test/meeting.mp4', download: 'meeting.mp4' };
    expect(clicks).toEqual([click, click]);
    const outside = { target: '_blank', rel: 'noopener noreferrer', referrer: '' };
    expect(targets).toEqual([outside, outside]);
    expect(document.querySelector('iframe') === null).toBe(true);
  });

  it('goes into a hidden frame once the press is too old for a new tab', async () => {
    stubDom();
    Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive: false } });
    await triggerFileDownload(bytesFetch, 'https://store.test/a.docx', 'a.docx');
    await triggerFileDownload(bytesFetch, 'https://store.test/b.docx', 'b.docx');
    const frames = document.querySelectorAll('iframe');
    expect(frames).toHaveLength(1);
    expect(frames[0].hidden).toBe(true);
    expect(frames[0].getAttribute('sandbox')).toBe('allow-downloads');
    expect(frames[0].getAttribute('allow')).toBe("autoplay 'none'");
    expect(targets).toEqual([
      { target: frames[0].name, rel: '', referrer: 'no-referrer' },
      { target: frames[0].name, rel: '', referrer: 'no-referrer' },
    ]);
  });
});
