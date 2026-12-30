import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MeetingRecordingResponse } from '../../../api/clients/meetingRecordings';
import { expectAbsent } from '../../../test/expectAbsent';
import { RecordingItem } from '../RecordingItem';

afterEach(cleanup);

function mountCard(status: MeetingRecordingResponse['status'], canDelete: boolean) {
  const calls: string[] = [];
  let trigger: HTMLElement | null = null;
  const recording = {
    id: 'rec-1',
    status,
    createdAt: '2026-12-01T08:00:00.000Z',
    durationSeconds: 754,
    sizeBytes: 2_000_000,
    endReason: null,
  } as MeetingRecordingResponse;
  render(
    <ul>
      <RecordingItem
        recording={recording}
        layout="cards"
        viewerZone="Asia/Jakarta"
        canDelete={canDelete}
        downloading={false}
        onPlay={() => calls.push('play')}
        onDownload={() => calls.push('download')}
        onDelete={(from) => {
          trigger = from;
          calls.push('delete');
        }}
      />
    </ul>
  );
  return { calls, trigger: () => trigger };
}

describe('a recording card on the page of a past meeting', () => {
  it('plays, downloads and deletes a ready recording from its own buttons', async () => {
    const user = userEvent.setup();
    const card = mountCard('ready', true);
    await user.click(screen.getByRole('button', { name: 'Play' }));
    await user.click(screen.getByRole('button', { name: 'Download' }));
    const remove = screen.getByRole('button', { name: 'Delete' });
    await user.click(remove);
    expect(card.calls).toEqual(['play', 'download', 'delete']);
    // The dialog gives the focus back to this button.
    expect(card.trigger() === remove).toBe(true);
  });

  it('shows no Delete to someone who may not delete', () => {
    mountCard('ready', false);
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Delete' }));
  });

  it('offers neither Play nor Download before the recording is ready', () => {
    mountCard('failed', true);
    expect(screen.getByText('Failed')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Play' }));
    expectAbsent(screen.queryByRole('button', { name: 'Download' }));
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy();
  });
});
