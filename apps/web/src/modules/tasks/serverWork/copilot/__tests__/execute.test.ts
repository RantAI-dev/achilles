import { describe, expect, it } from 'bun:test';
import { createIdempotencyKeyStore } from '../execute';

describe('Copilot idempotency keys', () => {
  it('reuses a key only for the same preview and canonical body', () => {
    const keys = createIdempotencyKeyStore();
    const body = { title: 'Same', projectId: null };
    const first = keys.keyFor('preview-1', body);
    expect(keys.keyFor('preview-1', { projectId: null, title: 'Same' })).toBe(first);
    expect(first).toBeTruthy();

    const edited = keys.keyFor('preview-1', { title: 'Edited', projectId: null });
    expect(edited).not.toBe(first);
    expect(keys.keyFor('preview-2', body)).not.toBe(first);

    keys.reset('preview-1');
    expect(keys.keyFor('preview-1', body)).not.toBe(first);
    keys.clear();
  });
});
