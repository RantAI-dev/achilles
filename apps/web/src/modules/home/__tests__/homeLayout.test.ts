import { describe, expect, test } from 'bun:test';
import { DEFAULT_LAYOUT, TEMPLATES, addWidget, moveWidget, parseLayout, removeWidget, resizeWidget, sameLayout, templateOf } from '../homeLayout';

describe('home layout', () => {
  test('parseLayout drops unknown widgets and repeats, and fixes sizes a widget does not allow', () => {
    const out = parseLayout([
      { id: 'inbox', size: 'l' },
      { id: 'nope', size: 'm' },
      { id: 'inbox', size: 'm' },
      { id: 'minical', size: 'f' },
    ]);
    expect(out).toEqual([
      { id: 'inbox', size: 'l' },
      { id: 'minical', size: 's' },
    ]);
    expect(parseLayout('broken')).toBeNull();
  });

  test('moveWidget puts the widget at the target index', () => {
    const ids = moveWidget(DEFAULT_LAYOUT, 0, 2).map((w) => w.id);
    expect(ids).toEqual(['inbox', 'upnext', 'files', 'due', 'composer']);
    expect(moveWidget(DEFAULT_LAYOUT, 4, 0)[0].id).toBe('composer');
    expect(moveWidget(DEFAULT_LAYOUT, 1, 1)).toBe(DEFAULT_LAYOUT);
  });

  test('resize only accepts the sizes the widget allows', () => {
    expect(resizeWidget(DEFAULT_LAYOUT, 'due', 'm').find((w) => w.id === 'due')?.size).toBe('m');
    expect(resizeWidget(DEFAULT_LAYOUT, 'due', 'f')).toBe(DEFAULT_LAYOUT);
  });

  test('add appends at the default size, once; remove takes it out', () => {
    const added = addWidget(DEFAULT_LAYOUT, 'agents');
    expect(added.at(-1)).toEqual({ id: 'agents', size: 'm' });
    expect(addWidget(added, 'agents')).toBe(added);
    expect(removeWidget(added, 'agents')).toEqual(DEFAULT_LAYOUT);
  });

  test('templateOf recognises a template layout', () => {
    expect(templateOf(DEFAULT_LAYOUT)).toBe('overview');
    expect(templateOf(TEMPLATES.focus.widgets)).toBe('focus');
    expect(templateOf(removeWidget(DEFAULT_LAYOUT, 'files'))).toBeNull();
    expect(sameLayout(TEMPLATES.balanced.widgets, TEMPLATES.overview.widgets)).toBe(false);
  });
});
