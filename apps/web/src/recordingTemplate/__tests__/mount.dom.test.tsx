import { describe, expect, it, spyOn } from 'bun:test';
import { act, waitFor } from '@testing-library/react';
import type { Root } from 'react-dom/client';
import { mountRecordingTemplate } from '../mount';
import { MISSING_PARAMS_REASON } from '../params';
import { START_RECORDING } from '../recordingSignals';
import type { RoomLike } from '../roomLike';
import { FakeRoom, SEARCH, TOKEN } from './fakeRoom';

// Mounts the page the way the entry does, with the real console wiring. The spies stand in for the console.
function mount(search: string, room: RoomLike = new FakeRoom()) {
  const container = document.createElement('div');
  document.body.append(container);
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const error = spyOn(console, 'error').mockImplementation(() => {});
  let root: Root | undefined;
  act(() => {
    root = mountRecordingTemplate(container, { search, room });
  });
  const unmount = () => {
    act(() => root?.unmount());
    log.mockRestore();
    error.mockRestore();
    container.remove();
  };
  return { room, log, error, unmount };
}

describe('mountRecordingTemplate', () => {
  it('logs START_RECORDING through console.log once, after the room connects, with no error', async () => {
    const view = mount(SEARCH);
    try {
      await waitFor(() => expect(view.log).toHaveBeenCalledWith(START_RECORDING));
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 64)));
      expect(view.log.mock.calls).toEqual([[START_RECORDING]]);
      expect(view.error).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it('reports a missing parameter through console.error, without the token, and never logs START', async () => {
    const view = mount(`?token=${TOKEN}`);
    try {
      await waitFor(() => expect(view.error).toHaveBeenCalledWith('recording template: the url or token parameter is missing'));
      expect(document.querySelector('.error')?.textContent).toBe(MISSING_PARAMS_REASON);
      expect(view.log).not.toHaveBeenCalled();
      expect(JSON.stringify([view.log.mock.calls, view.error.mock.calls])).not.toContain(TOKEN);
    } finally {
      view.unmount();
    }
  });
});
