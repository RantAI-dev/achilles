import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingSidePanel, MeetingSidePanelDrawer, type MeetingPanel } from '../MeetingSidePanel';

afterEach(cleanup);

const PANELS: MeetingPanel[] = ['participants', 'notes', 'chat'];
const CLOSE_LABEL: Record<MeetingPanel, string> = {
  participants: 'Close participants',
  notes: 'Close notes',
  chat: 'Close chat',
};

function nodes() {
  return {
    participants: <div>People body</div>,
    notes: <div>Notes body</div>,
    chat: <div>Chat body</div>,
  };
}

describe('MeetingSidePanel desktop focus return', () => {
  for (const panel of PANELS) {
    it(`closing ${panel} with its close button returns focus to its bar button`, async () => {
      const user = userEvent.setup();
      function Harness() {
        const [open, setOpen] = useState(true);
        return (
          <div>
            <button type="button" data-meeting-panel-button={panel}>
              {panel}
            </button>
            {open && (
              <MeetingSidePanel panel={panel} onClose={() => setOpen(false)} {...nodes()} />
            )}
          </div>
        );
      }
      render(<Harness />);
      await user.click(screen.getByRole('button', { name: CLOSE_LABEL[panel] }));
      expectAbsent(screen.queryByRole('button', { name: CLOSE_LABEL[panel] }));
      expect(document.activeElement).toBe(screen.getByRole('button', { name: panel }));
    });
  }
});

describe('MeetingSidePanelDrawer sheet focus return', () => {
  for (const panel of PANELS) {
    it(`Escape closes the ${panel} sheet and returns focus to its bar button`, async () => {
      function Harness() {
        const [openPanel, setOpenPanel] = useState<MeetingPanel | null>(panel);
        return (
          <div>
            <button
              type="button"
              data-meeting-panel-button={panel}
              onClick={() => setOpenPanel(panel)}
            >
              {panel}
            </button>
            <MeetingSidePanelDrawer
              panel={openPanel}
              onClose={() => setOpenPanel(null)}
              {...nodes()}
            />
          </div>
        );
      }
      render(<Harness />);
      const dialog = await screen.findByRole('dialog');
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      // This DOM has no CSS animation engine, so the animationend a browser fires is sent by hand.
      fireEvent.animationEnd(dialog);
      await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
      expect(document.activeElement).toBe(screen.getByRole('button', { name: panel }));
    });
  }
});
