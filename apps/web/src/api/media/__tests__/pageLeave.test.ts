import { describe, expect, it } from 'bun:test';
import { disconnectOnPageHide } from '../pageLeave';

function fakeRoom() {
  return {
    disconnects: 0,
    async disconnect() {
      this.disconnects += 1;
    },
  };
}

describe('disconnectOnPageHide', () => {
  it('ignores beforeunload, which a file download also fires while the page stays', () => {
    const page = new EventTarget();
    const room = fakeRoom();
    disconnectOnPageHide(room, page as unknown as Window);
    page.dispatchEvent(new Event('beforeunload'));
    expect(room.disconnects).toBe(0);
  });

  it('disconnects on pagehide, when the page really goes away', () => {
    const page = new EventTarget();
    const room = fakeRoom();
    disconnectOnPageHide(room, page as unknown as Window);
    page.dispatchEvent(new Event('pagehide'));
    expect(room.disconnects).toBe(1);
  });

  it('stops listening once the returned stop function runs', () => {
    const page = new EventTarget();
    const room = fakeRoom();
    const stop = disconnectOnPageHide(room, page as unknown as Window);
    stop();
    page.dispatchEvent(new Event('pagehide'));
    expect(room.disconnects).toBe(0);
  });

  it('does nothing without a window', () => {
    expect(() => disconnectOnPageHide(fakeRoom(), undefined)()).not.toThrow();
  });
});
