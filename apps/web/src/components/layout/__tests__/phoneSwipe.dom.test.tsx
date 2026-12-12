import { describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { TooltipProvider } from '../../ui/tooltip';
import { closesMenuSheet } from '../phone/PhoneDrawer';
import { usePhoneSwipeOpen } from '../phone/usePhoneSwipeOpen';
import { SidebarSectionAddButton } from '../SidebarSectionAddButton';

const Page: React.FC<{ onOpen: () => void }> = ({ onOpen }) => (
  <div {...usePhoneSwipeOpen(true, onOpen)}>
    <p>Page</p>
    <div data-no-swipe>Widget grid</div>
    <div style={{ overflowX: 'auto' }}>Wide row</div>
    {createPortal(<div role="dialog">Sheet</div>, document.body)}
  </div>
);

const setup = () => {
  const onOpen = mock(() => {});
  render(<Page onOpen={onOpen} />);
  return onOpen;
};

const swipeRight = (el: HTMLElement, from = 80) => {
  fireEvent.touchStart(el, { touches: [{ clientX: from, clientY: 300 }] });
  fireEvent.touchMove(el, { touches: [{ clientX: from + 140, clientY: 304 }] });
  fireEvent.touchEnd(el, { changedTouches: [{ clientX: from + 140, clientY: 304 }] });
};

describe('the swipe that opens the side drawer', () => {
  it('opens it from the page', () => {
    const onOpen = setup();
    swipeRight(screen.getByText('Page'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('leaves the left edge to the browser back swipe', () => {
    const onOpen = setup();
    swipeRight(screen.getByText('Page'), 10);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('ignores a swipe inside a sheet portalled out of the page', () => {
    const onOpen = setup();
    swipeRight(screen.getByText('Sheet'));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('ignores an area that owns sideways drags, and a sideways scroller', () => {
    const onOpen = setup();
    swipeRight(screen.getByText('Widget grid'));
    const row = screen.getByText('Wide row');
    Object.defineProperty(row, 'scrollWidth', { value: 900 });
    Object.defineProperty(row, 'clientWidth', { value: 390 });
    swipeRight(row);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

it('keeps the drawer open for a "+" with an inline form, and closes it for one that opens a dialog', () => {
  render(
    <TooltipProvider>
      <SidebarSectionAddButton tooltip="New Table" opensInline onClick={() => {}} />
      <SidebarSectionAddButton tooltip="New Space" onClick={() => {}} />
    </TooltipProvider>
  );
  expect(closesMenuSheet(screen.getByRole('button', { name: 'New Table' }))).toBe(false);
  expect(closesMenuSheet(screen.getByRole('button', { name: 'New Space' }))).toBe(true);
});
