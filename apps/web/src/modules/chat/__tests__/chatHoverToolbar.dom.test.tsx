import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render } from '@testing-library/react';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { MessageHoverToolbar } from '../MessageHoverToolbar';

afterEach(() => {
  cleanup();
});

// W2-21 item 8: the hover bar sits beside the hovered bubble, in the row's empty space, aligned with
// the bubble's top edge, so it overlaps no bubble. Below lg there is no room beside a bubble, and the bar
// moves into the bubble's own top-right corner instead. jsdom-style tests cannot lay out, so the classes
// that place it are the proof; the captures show the result.
describe('W2-21 item 8: hover toolbar placement', () => {
  function toolbarClasses(label: string, isSelf: boolean): string[] {
    const { getByLabelText, unmount } = render(
      <TooltipProvider>
        <div className="group/bubble relative">
          <MessageHoverToolbar isSelf={isSelf} canReply canQuote onReply={() => {}} onQuote={() => {}} />
        </div>
      </TooltipProvider>
    );
    const toolbar = getByLabelText(label).closest<HTMLElement>('.absolute');
    if (!toolbar) throw new Error('toolbar not found');
    const classes = toolbar.className.split(/\s+/);
    unmount();
    return classes;
  }

  it('an own bubble gets the bar to its left, aligned with the top edge, and never above the bubble', () => {
    const classes = toolbarClasses('Reply in thread', true);
    expect(classes).toContain('lg:@min-[720px]/timeline:right-full');
    expect(classes).toContain('lg:@min-[720px]/timeline:top-0');
    expect(classes).not.toContain('bottom-full');
    expect(classes).not.toContain('-top-3');
  });

  it('another bubble gets the bar to its right, aligned with the top edge, and never above the bubble', () => {
    const classes = toolbarClasses('Reply in thread', false);
    expect(classes).toContain('lg:@min-[720px]/timeline:left-full');
    expect(classes).toContain('lg:@min-[720px]/timeline:top-0');
    expect(classes).not.toContain('bottom-full');
    expect(classes).not.toContain('-top-3');
  });

  it('keeps the bar in the bubble and the bubble wide when the timeline is narrow', () => {
    const classes = toolbarClasses('Reply in thread', false);
    // The corner placement is the default; the side placement needs a wide timeline.
    expect(classes).toContain('top-1');
    expect(classes).toContain('right-1');
    expect(classes).not.toContain('lg:left-full');
  });

  it("below lg the bar sits in the bubble's own top-right corner for both sides, never above the bubble", () => {
    expect(toolbarClasses('Reply in thread', true)).toEqual(expect.arrayContaining(['right-1', 'top-1']));
    expect(toolbarClasses('Reply in thread', false)).toEqual(expect.arrayContaining(['right-1', 'top-1']));
  });
});
