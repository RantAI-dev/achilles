/** The CSV download of an open sheet screen: one at a time, ended when the screen closes. */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { triggerFileDownload } from '../../../../api/clients/fileDownload';
import { exportSheetCsv } from '../../../../api/clients/sheetExports';
import { useFeatureTransport, useRuntime } from '../../../../api/RuntimeProvider';
import type { DocSession } from '../../../../lib/docSync/types';
import type { SheetLeave } from '../screen/types';
import { startCsvDownload } from './csvDownload';

export interface CsvDownloadControl {
  busy: boolean;
  /** False when the open cell cannot be written: nothing was started. */
  start(): boolean;
}

export function useCsvDownload(session: DocSession, sheet: RefObject<SheetLeave | null>) {
  const transport = useFeatureTransport('sheets.export');
  const external = useRuntime().router.external('sheets.export');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);

  const start = (): boolean => {
    const open = sheet.current;
    if (running.current || !open) return true;
    // Read now: writing the cell or a click on a tab can change the sheet that is shown.
    const sheetId = open.sheetId();
    const abort = new AbortController();
    const started = startCsvDownload({
      session,
      write: open.write,
      writing: open.writing,
      hidden: open.hidesRows(sheetId),
      request: (signal) => exportSheetCsv(transport, session.assetId, sheetId, signal),
      open: (url, filename) => triggerFileDownload(external, url, filename),
      signal: abort.signal,
    });
    if (started === false) return false;
    running.current = abort;
    setBusy(true);
    setMessage(null);
    void started.then((said) => {
      running.current = null;
      if (abort.signal.aborted) return;
      setBusy(false);
      setMessage(said);
    });
    return true;
  };

  return { busy, message, start, dismiss: () => setMessage(null) };
}
