import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { demoRuntime } from '../../../../api/demoRuntime';
import type { DemoNotifyDraft } from '../../../../api/demoRuntimeTypes';
import { clearPersistedWorkspace } from '../../../../data/persistence';
import { useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { Providers } from '../../connectedWork/__tests__/harness';
import type { WorkSource } from '../types';
import { useSourceWorkController } from '../useSourceWork';
import { useWorkCommands } from '../useWorkCommands';

const source: WorkSource = {
  ref: { sourceModule: 'meetings', resourceType: 'meeting', resourceId: 'mtg-notify' },
  key: 'meetings:meeting:mtg-notify',
  label: 'Launch sync',
  title: 'Launch sync',
  moduleLabel: 'Meetings',
  kindLabel: 'Meeting',
};

let app: ReturnType<typeof useAchilles>;
let controller: ReturnType<typeof useSourceWorkController>;
let commands: ReturnType<typeof useWorkCommands>;

function Host() {
  app = useAchilles();
  controller = useSourceWorkController({ source });
  commands = useWorkCommands('drawer');
  return <p>ready</p>;
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  clearPersistedWorkspace();
});
afterEach(() => cleanup());

describe('work created outside the Work screens in demo mode', () => {
  it('tells the assignee once when a capture or a Copilot command gives them work', async () => {
    const drafts: DemoNotifyDraft[] = [];
    const onNotify = (draft: DemoNotifyDraft) => void drafts.push(draft);
    render(
      <Providers options={{ onNotify }}>
        <Host />
      </Providers>,
    );
    await screen.findByText('ready');
    await waitFor(() => expect(app.tasks.length).toBeGreaterThan(0));
    const other = app.users.find((user) => user.id !== app.currentUser.id && user.orgRole === 'member')!;

    let itemId = '';
    await act(async () => {
      const result = await controller.createDirect({ title: 'From the meeting', projectId: null, assigneeId: other.id });
      itemId = result.itemId!;
    });
    expect(drafts.map((draft) => [draft.kind, draft.recipientId, draft.target.id])).toEqual([
      ['work_assigned', other.id, itemId],
    ]);
    const created = app.tasks.find((task) => task.id === itemId)!;
    expect(drafts[0]!.preview).toBe(`${created.key} From the meeting`);

    // The same source again finds the first item, so nobody is told twice.
    await act(async () => {
      await controller.createDirect({ title: 'From the meeting', projectId: null, assigneeId: other.id });
    });
    expect(drafts).toHaveLength(1);

    // Work for yourself notifies nobody; handing it over does.
    act(() => void commands.submit('Buat task Cek harga'));
    const open = () => commands.entries.find((entry) => entry.previewStatus === 'open')!;
    act(() => void commands.confirm(open().id));
    expect(drafts).toHaveLength(1);
    const mine = app.tasks.find((task) => task.title === 'Cek harga')!;
    act(() => void commands.submit(`Assign ${mine.key} to ${other.name}`));
    act(() => void commands.confirm(open().id));
    expect(app.tasks.find((task) => task.id === mine.id)!.assigneeId).toBe(other.id);
    expect(drafts.slice(1).map((draft) => [draft.kind, draft.recipientId, draft.target.id])).toEqual([
      ['work_assigned', other.id, mine.id],
    ]);
  });
});
