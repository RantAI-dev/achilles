import type { components } from '../schema.gen';
import type { Transport } from '../http';

export type DocExportFile = components['schemas']['OfficeExportView'];

/** Has the server write a Doc as a Word file, and answers with where to fetch it. */
export function exportDocAsWord(t: Transport, assetId: string): Promise<DocExportFile> {
  return t.request<DocExportFile>({
    method: 'POST',
    path: `/v1/docs/${encodeURIComponent(assetId)}/exports`,
    body: { format: 'docx' },
  });
}
