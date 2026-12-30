// The room row of the full form: an archived room can still be removed, the list closes without
// closing the form, and the keyboard follows each room action. The guest chips keep focus too.
import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { RoomResponse } from '../../../api/clients/calendar';
import { Dialog, DialogContent, DialogTitle } from '../../../components/ui/dialog';
import { expectAbsent } from '../../../test/expectAbsent';
import type { UserProfile } from '../../../types/achilles';
import { EventFormRoom } from '../EventFormRoom';
import { QuickCreateGuests } from '../QuickCreateGuests';
import { roomRow } from './calendarFullDay.harness';

afterEach(cleanup);

const BOARDROOM = roomRow() as unknown as RoomResponse;
const ATRIUM = roomRow({ id: 'room-atrium', name: 'Atrium' }) as unknown as RoomResponse;

function RoomInForm({ initial, onDialogChange, rooms = [BOARDROOM] }: { initial: string; onDialogChange: (open: boolean) => void; rooms?: RoomResponse[] }) {
  const [roomId, setRoomId] = useState(initial);
  return (
    <Dialog open onOpenChange={onDialogChange}>
      <DialogContent>
        <DialogTitle>New Event</DialogTitle>
        <EventFormRoom rooms={rooms} roomId={roomId} onChange={setRoomId} required={false} conflicts={[]} timeZone="UTC" />
      </DialogContent>
    </Dialog>
  );
}

describe('event form room', () => {
  it('offers Remove room for a room that was archived', async () => {
    render(<RoomInForm initial="archived-room" onDialogChange={() => {}} />);
    expect(screen.getByText('Room no longer available')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Remove room' }));
    expect(screen.getByRole('button', { name: 'Add room' })).toBeTruthy();
  });

  it('closes only the list on Escape or Cancel, and keeps the keyboard on the room', async () => {
    const onDialogChange = mock(() => {});
    render(<RoomInForm initial="" onDialogChange={onDialogChange} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'Add room' }));
    const list = screen.getByRole('group', { name: 'Rooms' });
    await waitFor(() => expect(list.contains(document.activeElement)).toBe(true));
    await user.keyboard('{Escape}');
    expectAbsent(screen.queryByRole('group', { name: 'Rooms' }));
    expect(onDialogChange).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add room' })));

    await user.click(screen.getByRole('button', { name: 'Add room' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expectAbsent(screen.queryByRole('group', { name: 'Rooms' }));

    await user.click(screen.getByRole('button', { name: 'Add room' }));
    await user.click(within(screen.getByRole('group', { name: 'Rooms' })).getByRole('button', { name: /Boardroom/ }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Room: Boardroom' })));

    await user.click(screen.getByRole('button', { name: 'Remove room' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add room' })));
  });

  it('puts the keyboard on the chosen room when the list opens again', async () => {
    render(<RoomInForm initial="room-atrium" rooms={[BOARDROOM, ATRIUM]} onDialogChange={() => {}} />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Room: Atrium' }));
    const chosen = within(screen.getByRole('group', { name: 'Rooms' })).getByRole('button', { name: /Atrium/ });
    await waitFor(() => expect(document.activeElement === chosen).toBe(true));
  });
});

describe('guest chips', () => {
  it('keep the keyboard in the guest field after a chip is removed', async () => {
    const grace = { id: 'u-grace', name: 'Grace Hopper', avatarColor: 'blue' } as UserProfile;
    function Guests() {
      const [ids, setIds] = useState([grace.id]);
      return <QuickCreateGuests people={[grace]} ids={ids} onChange={setIds} onSubmit={() => {}} />;
    }
    render(<Guests />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Remove Grace Hopper' }));
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Add guests' }));
  });
});
