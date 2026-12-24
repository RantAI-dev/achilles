/** Opens one stored log: the row, the seal, the records, and the search of what was inside. */
import type { Opened } from './across';
import type { Findings, ObjectResult } from './findings';
import type { RecordingKey } from './inputs';
import { parseLog } from './mlog';
import { checkRow, openLogObject, parseLogName } from './open';
import { Refusal } from './refusal';
import { searchText, searchWords, textsIn, type Sought } from './text';

export function refused(findings: Findings, object: string, error: unknown): void {
  if (!(error instanceof Refusal)) throw error;
  findings.problem(object, `rule ${error.rule} at offset ${error.offset}: ${error.message}`);
}

export async function openLog(
  result: ObjectResult,
  bytes: Uint8Array,
  keys: Map<string, RecordingKey>,
  list: Sought,
  findings: Findings,
): Promise<Opened | null> {
  const name = parseLogName(result.name);
  if (!name) {
    findings.problem(result.name, 'a log whose name gives no recording, fence and sequence number: it can not be opened');
    return null;
  }
  const key = keys.get(name.recording);
  if (!key) {
    findings.problem(result.name, 'no key for this recording: it does not open');
    return null;
  }
  const row = key.rows?.find((r) => r.fence === name.fence && r.seq === name.seq) ?? null;
  result.row = key.rows === null ? 'rows not given' : row ? 'row' : 'no row';
  try {
    if (row) checkRow(bytes, row);
    const plain = await openLogObject(bytes, key, name);
    result.checked.push('opened');
    for (const hit of searchText(plain, list.needles)) {
      findings.hit(result.name, 'text', `string ${hit.line} as ${hit.form} at offset ${hit.offset} of the opened log`);
    }
    const log = parseLog(plain);
    result.checked.push('parsed');
    for (const { offset, text } of log.texts) {
      for (const hit of searchText(Buffer.from(text), list.needles)) {
        findings.hit(result.name, 'text', `string ${hit.line} in the record at offset ${offset}`);
      }
      const words = new Set(textsIn(JSON.parse(text)).flatMap((field) => searchWords(field, list)));
      for (const line of words) findings.hit(result.name, 'text', `string ${line} as a word in the record at offset ${offset}`);
    }
    return { object: result.name, name, row, counted: key.rows === null || row !== null, log };
  } catch (error) {
    refused(findings, result.name, error);
    return null;
  }
}
