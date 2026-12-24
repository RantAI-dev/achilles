// The marks on the slide and the counts in the film strip.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen } from '@testing-library/react';
import { cards, listed, openCommented, panel, resetDemo, root, settle, thread } from './support';

const { matchMedia } = window;
afterEach(() => {
  window.matchMedia = matchMedia;
  resetDemo();
});

const names = (selector: string) => [...document.querySelectorAll(selector)].map((mark) => mark.getAttribute('aria-label'));
const marks = () => names('[data-comment-mark]');
const inStrip = () => [...document.querySelectorAll('[role="option"]')].map((option) => option.querySelector('[data-comments]'));
const counts = () => inStrip().flatMap((count) => (count ? [count.textContent] : []));
const press = async (name: string) => {
  await act(async () => void fireEvent.click(screen.getByRole('button', { name })));
};

describe('the marks of a deck', () => {
  it('count the open threads of an object, of the slide and of each slide in the strip', async () => {
    const doc = await openCommented();
    await thread(doc, 's1', doc.ids.box, 'First');
    await thread(doc, 's1', doc.ids.box, 'Second');
    await thread(doc, 's1', null, 'The slide');
    await thread(doc, doc.ids.second, doc.ids.far, 'Over there');
    await thread(doc, 's1', 'eGone', 'No place');
    expect(marks()).toStrictEqual(['1 comment on Slide 1', '2 comments on Text box on slide 1']);
    expect(counts()).toStrictEqual(['3', '1']);
    // A control inside an option is read badly, so the count is for the eye and the option's name says it.
    expect(root()!.querySelector('[role="option"] :is(button, a[href], input, select, textarea, [tabindex])') === null).toBe(true);
    expect(inStrip()[0]!.getAttribute('aria-hidden')).toBe('true');
    expect(root()!.querySelector('[role="option"]')!.getAttribute('aria-label')).toContain('3 comments');
    await act(async () => void fireEvent.click(cards().find((card) => card.textContent!.includes('The slide'))!.querySelector('[aria-label^="Show"]')!));
    await act(async () => void fireEvent.click(cards()[0].querySelector('button:not([aria-label])')!));
    await settle(doc);
    expect(marks()).toStrictEqual(['2 comments on Text box on slide 1']);
  }, 20000);

  it('open the panel at their thread, without touching what is chosen', async () => {
    const doc = await openCommented();
    await thread(doc, 's1', doc.ids.box, 'On the box');
    await thread(doc, doc.ids.second, null, 'Second slide');
    await press('1 comment on Text box on slide 1');
    expect(cards()[0].getAttribute('aria-current')).toBe('true');
    expect(root()!.querySelector('button[data-id][aria-pressed="true"]') === null).toBe(true);
    await act(async () => void fireEvent.click(inStrip()[1]!));
    expect(cards()[1].getAttribute('aria-current')).toBe('true');
    expect(root()!.querySelector('[role="option"][aria-current="true"]')!.getAttribute('aria-label')).toContain('Slide 2');
  }, 20000);

  it('open the sheet where the panel is not beside the slide, and are not in a show', async () => {
    window.matchMedia = ((query: string) => ({ matches: query === '(width < 64rem)', addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
    const doc = await openCommented();
    await thread(doc, 's1', null, 'The slide');
    expect(panel() === null).toBe(true);
    await press('1 comment on Slide 1');
    expect(listed()).toStrictEqual(['The slide']);
    await press('Close dialog');
    await settle(doc);
    await press('Present');
    const show = document.querySelector('[role="dialog"]')!;
    expect(show.querySelector('[data-comment-mark]') === null).toBe(true);
  }, 20000);
});
