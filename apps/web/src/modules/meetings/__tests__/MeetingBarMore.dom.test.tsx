import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingBarMore } from '../MeetingBarMore';

afterEach(cleanup);

describe('MeetingBarMore', () => {
  it('has no Raise hand item when no raise-hand handler is given', async () => {
    render(<MeetingBarMore onShare={() => {}} onReact={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(await screen.findByRole('menuitem', { name: 'Share screen' })).toBeTruthy();
    expect(!!screen.queryByRole('menuitem', { name: 'Raise hand' })).toBe(false);
  });

  it('shows Raise hand, and toggles it, when a raise-hand handler is given', async () => {
    let raised = 0;
    render(<MeetingBarMore onRaiseHand={() => (raised += 1)} onReact={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Raise hand' }));
    expect(raised).toBe(1);
  });

  it('reads Stop sharing while the call is sharing, and stops the share from there', async () => {
    let stopped = 0;
    render(<MeetingBarMore sharing onShare={() => (stopped += 1)} onReact={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop sharing' }));
    expect(stopped).toBe(1);
    expect(!!screen.queryByRole('menuitem', { name: 'Share screen' })).toBe(false);
  });

  it('shows Add people, and calls it, only when the handler is given', async () => {
    let added = 0;
    render(<MeetingBarMore onAddPeople={() => (added += 1)} onReact={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add people' }));
    expect(added).toBe(1);
  });

  it('has no Add people item without the handler, as in a call', async () => {
    render(<MeetingBarMore onShare={() => {}} onReact={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(await screen.findByRole('menuitem', { name: 'Share screen' })).toBeTruthy();
    expectAbsent(screen.queryByRole('menuitem', { name: 'Add people' }));
  });
});
