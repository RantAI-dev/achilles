import type { OfficeImportFormat } from '../../../api/clients/officeImports';
import { uploadRefusal, type UploadLimits } from '../../../api/uploadLimits';
import { formatBytes } from '../../../lib/formatBytes';
import type { OfficeImportKind } from './importKinds';

export type ImportFileCheck =
  | { format: OfficeImportFormat; refusal: null }
  | { format: null; refusal: string };

export function acceptedEndings(kind: OfficeImportKind): string {
  return kind.files.map((f) => f.ending).join(',');
}

/** ".xlsx up to 50 MB, .csv up to 10 MB". */
export function fileLimitsText(kind: OfficeImportKind): string {
  return kind.files.map((f) => `${f.ending} up to ${formatBytes(f.maxBytes, Math.floor)}`).join(', ');
}

/** The format of a picked file, or why it must not be uploaded. Nothing is sent for a refused file. */
export function checkImportFile(
  kind: OfficeImportKind,
  file: { name: string; size: number },
  limits: UploadLimits
): ImportFileCheck {
  const name = file.name.toLowerCase();
  const match = kind.files.find((f) => name.endsWith(f.ending.toLowerCase()));
  const refuse = (refusal: string): ImportFileCheck => ({ format: null, refusal });
  if (!match) {
    return refuse(`Choose a ${kind.files.map((f) => f.ending).join(' or ')} file.`);
  }
  if (file.size === 0) return refuse(`"${file.name}" is empty. Choose another file.`);
  if (file.size > match.maxBytes) {
    const limit = formatBytes(match.maxBytes, Math.floor);
    return refuse(`"${file.name}" is larger than the ${limit} limit for a ${match.ending} file.`);
  }
  const serverRefusal = uploadRefusal(file, limits);
  if (serverRefusal !== null) return refuse(serverRefusal);
  return { format: match.format, refusal: null };
}
