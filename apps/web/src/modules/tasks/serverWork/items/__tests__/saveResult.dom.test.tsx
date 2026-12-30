import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { refreshLiveWork } from '../../liveRefresh';
import { renderServerItems } from './harness';
import { createMockServer, TASK_ID } from './mockServer';

afterEach(() => resetAllStores());

async function openTask() {
  const server = createMockServer();
  const view = renderServerItems(server, { props: { itemId: TASK_ID } });
  const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
  await within(aside).findByLabelText('Title');
  await within(aside).findByText('Please double-check the pricing copy.');
  await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
  const field = (name: string) => within(aside).getByLabelText(name) as HTMLInputElement;
  const save = () => within(aside).getByRole('button', { name: 'Save changes' });
  // The block that holds the button and what became of the save.
  const besideSave = within(save().parentElement!.parentElement!);
  const changeElsewhere = (changes: Record<string, unknown>) => {
    const row = server.state.details.get(TASK_ID)!;
    Object.assign(row, changes);
    row.version += 1;
  };
  return { server, view, aside, field, save, besideSave, changeElsewhere };
}

it('says beside Save what clashes and what the other person saved, then that the save went through', async () => {
  const { aside, field, save, besideSave, changeElsewhere } = await openTask();
  fireEvent.change(field('Title'), { target: { value: 'My title' } });
  fireEvent.change(field('Description'), { target: { value: 'My notes' } });
  changeElsewhere({ title: 'Their title', description: 'Their long notes' });
  fireEvent.click(save());

  const alert = await besideSave.findByRole('alert');
  expect(alert.textContent).toContain('Title is now “Their title”');
  expect(alert.textContent).toContain('Description was changed');
  expect(alert.textContent?.includes('Their long notes')).toBe(false);
  expect(within(aside).getAllByRole('alert')).toHaveLength(1);

  fireEvent.click(save());
  await waitFor(() => expect(within(aside).getByText('Changes saved.').getAttribute('role')).toBe('status'));
  expectAbsent(within(aside).queryByRole('alert'));
  const statuses = besideSave.getAllByRole('status');
  expect(statuses.map((node) => node.textContent)).toContain('Changes saved.');
});

it('names a clash seen by a background read, without revealing a hidden name', async () => {
  const { view, field, save, besideSave, changeElsewhere } = await openTask();
  fireEvent.change(field('Priority'), { target: { value: 'low' } });
  fireEvent.change(field('Due date'), { target: { value: '2027-01-05' } });
  const assignee = within(field('Assignee')).getAllByRole('option') as HTMLOptionElement[];
  const other = assignee.find((option) => option.value !== field('Assignee').value)!;
  fireEvent.change(field('Assignee'), { target: { value: other.value } });
  changeElsewhere({ priority: 'urgent', dueOn: '2027-02-09', assigneeId: 'u-hidden' });
  await act(async () => {
    refreshLiveWork(view.queryClient, { now: Date.now() + 16_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  fireEvent.click(save());

  const alert = await besideSave.findByRole('alert');
  expect(alert.textContent).toContain('Priority is now Urgent');
  expect(alert.textContent).toContain('Due date is now Feb 9, 2027');
  expect(alert.textContent).toContain('Assignee is now Name not available');
  expect(alert.textContent?.includes('u-hidden')).toBe(false);
});
