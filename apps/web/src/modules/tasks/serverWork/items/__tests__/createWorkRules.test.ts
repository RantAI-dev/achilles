import { describe, expect, it } from 'bun:test';
import { buildCreateWorkBody, initialCreateDraft } from '../createWorkRules';

describe('buildCreateWorkBody image limit', () => {
  it('accepts 20 images and refuses more than 20 images', () => {
    const draft = {
      ...initialCreateDraft({}, undefined, 'user-1'),
      title: 'Many images',
    };
    const twenty = Array.from({ length: 20 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const twentyOne = [...twenty, '00000000-0000-4000-8000-000000000020'];

    const ok = buildCreateWorkBody(draft, twenty);
    expect(ok.ok).toBe(true);

    const refused = buildCreateWorkBody(draft, twentyOne);
    expect(refused).toEqual({ ok: false, error: 'Use at most 20 images.' });
  });
});
