import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MediaDeviceOption, MediaSession } from '../../../../../api/media/mediaSession';
import { seedWorkspaceDataSource } from '../../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../../store/AchillesContext';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { DeviceToggleButton } from '../DeviceToggleButton';
import { expectNamedButtons } from './testUtils';

afterEach(() => {
  cleanup();
});

const MICS: MediaDeviceOption[] = [
  { deviceId: 'mic-built-in', label: 'Built-in microphone' },
  { deviceId: 'mic-headset', label: 'Headset microphone' },
];

function fakeSession(options: { withDevices: boolean; switchFails?: boolean }) {
  const switchDevice = mock(async (_kind: string, _id: string) => {
    if (options.switchFails) throw new Error('device busy');
  });
  const listDevices = mock(async () => MICS.map((m) => ({ ...m })));
  const base = {
    getSnapshot: () => ({ connection: 'connected', participants: [], reactions: [], mutedByHost: false, disconnectReason: null }),
    subscribe: () => () => {},
    setMicrophone: async () => {},
    setCamera: async () => {},
    setScreenShare: async () => {},
    setHandRaised: async () => {},
    sendReaction: async () => {},
    attach: () => () => {},
    leave: async () => {},
  };
  const session = options.withDevices
    ? { ...base, listDevices, getActiveDevice: mock(() => 'mic-built-in'), switchDevice }
    : base;
  return { session: session as unknown as MediaSession, listDevices, switchDevice };
}

function renderButton(props: Partial<Parameters<typeof DeviceToggleButton>[0]> & { session: MediaSession | null }) {
  const onToggle = mock(() => {});
  const utils = render(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <DeviceToggleButton
        kind="microphone"
        on
        onToggle={onToggle}
        ariaLabel="Turn off microphone"
        session={props.session}
        {...props}
      />
    </AchillesProvider>
  );
  return { ...utils, onToggle };
}

describe('DeviceToggleButton', () => {
  it('hides the chevron when the session cannot list devices', () => {
    renderButton({ session: fakeSession({ withDevices: false }).session });
    expectAbsent(screen.queryByRole('button', { name: 'Choose microphone' }));
    expect(screen.getByRole('button', { name: 'Turn off microphone' })).toBeTruthy();
  });

  it('shows the chevron and the toggle label for the mic state', () => {
    renderButton({ session: fakeSession({ withDevices: true }).session });
    expect(screen.getByRole('button', { name: 'Choose microphone' })).toBeTruthy();
    expect(screen.getByText('Mute')).toBeTruthy();
  });

  it('shows Unmute and the red off state when the microphone is off', () => {
    renderButton({ session: fakeSession({ withDevices: true }).session, on: false });
    expect(screen.getByText('Unmute')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off microphone' }).className).toContain('bg-destructive');
  });

  it('calls onToggle from the toggle half', () => {
    const { onToggle } = renderButton({ session: null });
    fireEvent.click(screen.getByRole('button', { name: 'Turn off microphone' }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('loads the devices on open and checks the active one', async () => {
    const { session, listDevices } = fakeSession({ withDevices: true });
    renderButton({ session });
    fireEvent.click(screen.getByRole('button', { name: 'Choose microphone' }));

    const built = await screen.findByRole('menuitemradio', { name: 'Built-in microphone' });
    const headset = screen.getByRole('menuitemradio', { name: 'Headset microphone' });
    expect(built.getAttribute('aria-checked')).toBe('true');
    expect(headset.getAttribute('aria-checked')).toBe('false');
    expect(listDevices).toHaveBeenCalledTimes(1);
  });

  it('switches the device when one is chosen', async () => {
    const { session, switchDevice } = fakeSession({ withDevices: true });
    renderButton({ session });
    fireEvent.click(screen.getByRole('button', { name: 'Choose microphone' }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Headset microphone' }));

    await waitFor(() => expect(switchDevice).toHaveBeenCalledWith('audioinput', 'mic-headset'));
  });

  it('reports a failed switch through onError', async () => {
    const onError = mock((_message: string) => {});
    const { session } = fakeSession({ withDevices: true, switchFails: true });
    renderButton({ session, onError });
    fireEvent.click(screen.getByRole('button', { name: 'Choose microphone' }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Headset microphone' }));

    await waitFor(() => expect(onError).toHaveBeenCalledWith('Could not change the device'));
  });

  it('gives every button an accessible name, with the device menu open', async () => {
    const { session } = fakeSession({ withDevices: true });
    const { container } = renderButton({ session });
    expectNamedButtons(container);
    fireEvent.click(screen.getByRole('button', { name: 'Choose microphone' }));
    await screen.findByRole('menuitemradio', { name: 'Built-in microphone' });
    expectNamedButtons(document.body);
  });

  it('labels the camera toggle and chevron for a camera', () => {
    const session = fakeSession({ withDevices: true }).session;
    renderButton({ kind: 'camera', session, on: true, ariaLabel: 'Turn off camera' });
    expect(screen.getByText('Stop video')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose camera' })).toBeTruthy();
  });
});
