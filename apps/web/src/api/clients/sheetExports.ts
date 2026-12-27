import type { Transport } from '../http';

// The export route is not in openapi.json yet: the generated schema takes over when it is.
export interface SheetExport {
  id: string;
  format: 'csv';
  filename: string;
  url: string;
  urlExpiresAt: string;
}

/** The CSV of one sheet of a file, as the server has it stored. View access is enough. */
export function exportSheetCsv(t: Transport, assetId: string, sheetId: string, signal?: AbortSignal): Promise<SheetExport> {
  return t.request<SheetExport>({
    method: 'POST',
    path: `/v1/sheets/${encodeURIComponent(assetId)}/exports`,
    body: { format: 'csv', sheetId },
    signal,
  });
}
