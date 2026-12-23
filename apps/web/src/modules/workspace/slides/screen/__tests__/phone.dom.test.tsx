import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { fireEvent } from '@testing-library/react';
import { PHONE_QUERY } from '../../../../../lib/phone';
import { mount, room, slidesOf } from './support';

const { matchMedia } = window;
beforeAll(() => {
  window.matchMedia = ((query: string) => ({ matches: query === PHONE_QUERY, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
});
afterAll(() => {
  window.matchMedia = matchMedia;
});

describe('on a phone', () => {
  it('is only looked at: thumbnails in a row, buttons to go on and back and to present', async () => {
    const view = await mount(room(slidesOf(2)));
    expect(view.queryByRole('toolbar') === null).toBe(true);
    expect(view.queryByRole('application') === null).toBe(true);
    expect(view.queryByRole('region', { name: 'Speaker notes' }) === null).toBe(true);
    expect(view.getByRole('listbox').getAttribute('aria-orientation')).toBe('horizontal');
    view.key('Delete', {}, view.options()[0]);
    expect(view.options()).toHaveLength(2);
    fireEvent.click(view.getByRole('button', { name: 'Next slide' }));
    expect(view.open()).toBe(2);
    fireEvent.click(view.getByRole('button', { name: 'Previous slide' }));
    expect(view.open()).toBe(1);
    expect(view.getByRole('button', { name: 'Present' }) === null).toBe(false);
  });
});
