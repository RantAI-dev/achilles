import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { MeetingBarMore } from '../MeetingBarMore';
import { MeetingPhoneCallTop } from '../MeetingPhoneCallTop';
import { focusMeetingPanelButton } from '../MeetingSidePanel';
import { galleryFit } from '../stage/StageLayouts';
import { PHONE_SELF, phoneSelfBox } from '../stage/phoneSelfBox';
import { makeMeeting } from './recordingConsentHarness';

afterEach(cleanup);

const noop = () => {};

describe('the phone call top row and More', () => {
  it('closing the Participants sheet returns focus to the top-row Participants button', () => {
    render(
      <MeetingPhoneCallTop meeting={makeMeeting()} count={3} panel="participants" onPanelChange={noop} onBack={noop} host={null} />
    );
    focusMeetingPanelButton('participants');
    expect(document.activeElement === screen.getByRole('button', { name: 'Participants' })).toBe(true);
  });

  it('a panel opened from More returns focus to More', () => {
    render(<MeetingBarMore panels={[]} />);
    focusMeetingPanelButton('chat');
    expect(document.activeElement === screen.getByRole('button', { name: 'More' })).toBe(true);
  });

  it('More carries the unread chat count, in its name too, while Chat lives inside it', () => {
    const view = render(<MeetingBarMore panels={[]} chatUnread={3} />);
    const more = screen.getByRole('button', { name: 'More, 3 unread chat messages' });
    expect(more.textContent).toContain('3');
    view.rerender(<MeetingBarMore panels={[]} chatUnread={0} />);
    expect(screen.getByRole('button', { name: 'More' }).textContent).toBe('');
  });
});

describe('phoneSelfBox', () => {
  const PAD = 8;
  // Phone stages for the sizes where the self view covered a menu, with 5 and 6 people (you float).
  const cases: [number, number, number][] = [
    [360, 600, 4],
    [390, 520, 4],
    [390, 700, 5],
    [390, 700, 6],
    [390, 500, 2],
  ];

  for (const [width, height, others] of cases) {
    it(`keeps clear of every name and menu row at ${width}x${height} with ${others} others`, () => {
      const box = phoneSelfBox(others, { width, height }, PAD);
      const { positions, fit, boxWidth, boxHeight } = galleryFit(others, width - PAD * 2, height - PAD * 2, true);
      const originX = PAD + (width - PAD * 2 - boxWidth) / 2;
      const originY = PAD + (height - PAD * 2 - boxHeight) / 2;
      const left = width - box.right - box.width;
      for (const p of positions) {
        const tileRight = originX + p.left + fit.tileWidth;
        const rowBottom = originY + p.top + fit.tileHeight;
        const rowTop = rowBottom - 36;
        const overlapsX = tileRight > left && originX + p.left < width - box.right;
        const overlapsY = box.top < rowBottom && box.top + box.height > rowTop;
        expect(overlapsX && overlapsY).toBe(false);
      }
      expect(box.top >= PAD && box.top + box.height <= height - PAD).toBe(true);
      expect(box.height >= 64 && box.height <= PHONE_SELF.height).toBe(true);
      expect(Math.abs(box.width / box.height - PHONE_SELF.width / PHONE_SELF.height) < 0.02).toBe(true);
    });
  }
});
