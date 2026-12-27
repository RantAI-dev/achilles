// The sheet export client: its path, its body, its abort signal and the feature key that opens it.
import { describe, expect, it } from 'bun:test';
import { routeFeature } from '../../access';
import type { Transport, TransportRequest } from '../../http';
import { MIGRATED_MODULES } from '../../migratedModules';
import { exportSheetCsv } from '../sheetExports';

function recorder() {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      return { id: 'e1', format: 'csv', filename: 'Budget.csv', url: 'https://storage.test/e1', urlExpiresAt: '' } as T;
    },
  };
  return { requests, transport };
}

describe('sheetExports client', () => {
  it('asks for the CSV of one sheet of one file', async () => {
    const r = recorder();
    const signal = new AbortController().signal;

    const made = await exportSheetCsv(r.transport, 'file/1', 's1', signal);

    expect(made.filename).toBe('Budget.csv');
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0].method).toBe('POST');
    expect(r.requests[0].path).toBe('/v1/sheets/file%2F1/exports');
    expect(r.requests[0].body).toEqual({ format: 'csv', sheetId: 's1' });
    expect(r.requests[0].signal).toBe(signal);
  });
});

describe('sheets.export access', () => {
  const api = { mode: 'api', hybrid: false, migrated: [] } as const;

  it('is on only when the server names it', () => {
    expect(routeFeature('sheets.export', { ...api, capabilities: ['sheets.export'] })).toBe('api');
    expect(routeFeature('sheets.export', { ...api, capabilities: [] })).toBe('hidden');
    expect(routeFeature('sheets.export', { ...api, mode: 'demo', capabilities: ['sheets.export'] })).toBe('demo');
    expect(MIGRATED_MODULES).not.toContain('sheets.export');
  });
});
