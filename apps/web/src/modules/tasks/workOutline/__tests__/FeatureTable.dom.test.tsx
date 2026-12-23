import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../../test/expectAbsent';
import { FeatureTable, type FeatureArea, type FeatureItem } from '..';

afterEach(cleanup);

const feature = (id: string, name: string, extra: Partial<FeatureItem> = {}): FeatureItem => ({
  id,
  name,
  isChild: false,
  childCount: 0,
  stage: { label: 'Live', tone: 'cal-tone-green' },
  owner: { name: 'Alex', avatar: null },
  ...extra,
});
const AREAS: FeatureArea[] = [
  { id: 'a', name: 'Productivity', count: 2, features: [feature('f1', 'Work', { childCount: 1, expanded: true }), feature('f2', 'Tasks', { isChild: true })] },
  { id: 'b', name: 'Billing', count: 0, features: [] },
];

describe('feature table', () => {
  it('groups features by area and says when an area is empty', () => {
    render(<FeatureTable areas={AREAS} onOpen={() => {}} onToggle={() => {}} />);
    expect(within(screen.getByRole('rowgroup', { name: 'Area Productivity' })).getByText('Tasks')).toBeTruthy();
    expect(within(screen.getByRole('rowgroup', { name: 'Area Billing' })).getByText('No features in this area yet.')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /^Add feature/ }));
  });

  it('shows open work and releases only where the source knows them', async () => {
    const user = userEvent.setup();
    const onOpenWork = mock();
    const { rerender } = render(<FeatureTable areas={AREAS} onOpen={() => {}} onToggle={() => {}} />);
    expectAbsent(screen.queryByRole('columnheader', { name: 'Open work' }));
    rerender(
      <FeatureTable
        areas={[{ ...AREAS[0]!, features: [feature('f1', 'Work', { openWork: 5, release: '1.8' })] }]}
        onOpen={() => {}}
        onOpenWork={onOpenWork}
        onToggle={() => {}}
      />,
    );
    expect(screen.getByRole('columnheader', { name: 'Last release' })).toBeTruthy();
    await user.click(screen.getByTitle('Open work for Work'));
    expect(onOpenWork).toHaveBeenCalledWith('f1');
  });

  it('opens, folds and adds from the row and the area', async () => {
    const user = userEvent.setup();
    const calls: string[] = [];
    render(
      <FeatureTable areas={AREAS} onOpen={(id) => calls.push(`open ${id}`)} onToggle={(id) => calls.push(`fold ${id}`)} onAdd={(id) => calls.push(`add ${id}`)} />,
    );
    await user.click(screen.getByRole('button', { name: 'Tasks' }));
    await user.click(screen.getByRole('button', { name: 'Collapse Work' }));
    await user.click(screen.getByRole('button', { name: 'Add feature in Billing' }));
    expect(calls).toEqual(['open f2', 'fold f1', 'add b']);
  });
});
