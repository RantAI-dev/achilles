// A scripted server and the dialog mounted on it. Timers are fake in the dialog tests; `settle` lets the
// real work (hashing the file, React) finish.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { OfficeImportJob } from '../../../../api/clients/officeImports';
import { ApiError } from '../../../../api/errors';
import type { FetchLike, Transport, TransportRequest } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { OfficeImportDialog } from '../OfficeImportDialog';
import { OFFICE_IMPORT_KINDS, WORD_IMPORT_KIND, type OfficeImportKind } from '../importKinds';

export const MIB = 1024 * 1024;
export const BLOB_ID = '0193b2c4-7a1e-7c3f-9d2a-000000000001';
export const JOB_ID = '0193b2c4-7a1e-7c3f-9d2a-000000000002';
export const ASSET_ID = '0193b2c4-7a1e-7c3f-9d2a-000000000003';
export const WORD = WORD_IMPORT_KIND;

/** Puts a kind in the menu's list for one test; the answer takes it out again. */
export function offerKind(kind: OfficeImportKind): () => void {
  const list = OFFICE_IMPORT_KINDS as OfficeImportKind[];
  if (list.includes(kind)) return () => {};
  list.push(kind);
  return () => void list.splice(list.indexOf(kind), 1);
}

/** A kind nothing in the app knows: two endings with their own formats and limits. */
export const FAKE_KIND: OfficeImportKind = {
  id: 'fake',
  menuLabel: 'Import a table',
  title: 'Import a table',
  files: [
    { ending: '.xlsx', format: 'xlsx', maxBytes: 50 * MIB },
    { ending: '.csv', format: 'csv', maxBytes: 10 * MIB },
  ],
  leftOut: { charts: 'Pie charts' },
};

export function job(over: Partial<OfficeImportJob> = {}): OfficeImportJob {
  return {
    id: JOB_ID,
    format: 'docx',
    status: 'running',
    title: 'Report',
    spaceId: null,
    resultAssetId: null,
    dropped: [],
    error: null,
    createdAt: '2026-12-23T08:00:00.000Z',
    updatedAt: '2026-12-23T08:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    ...over,
  };
}

export const succeeded = (over: Partial<OfficeImportJob> = {}) =>
  job({ status: 'succeeded', resultAssetId: ASSET_ID, ...over });

export const refused = (status: number, code: string, retryAfterSeconds: number | null = null) =>
  new ApiError({ status, code, message: `raw server text for ${code}`, retryAfterSeconds });

type Answer = OfficeImportJob | Error;

export interface Script {
  /** Answers to `POST /v1/office/imports`, in order; the last one repeats. */
  start?: Answer[];
  /** Answers to the job read, in order; the last one repeats. */
  read?: Answer[];
  cancel?: Answer[];
  /** Holds the PUT of the bytes until the upload is aborted. */
  holdPut?: boolean;
  /** Holds the start answer until the test calls `releaseStart`. */
  holdStart?: boolean;
  /** Holds the cancel answer until the test calls `releaseCancel`. */
  holdCancel?: boolean;
  /** A job read that is never answered: only its abort ends it. */
  holdRead?: boolean;
}

export function scriptedServer(script: Script = {}) {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const puts: string[] = [];
  const gate = () => {
    let open = () => {};
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { wait, open: () => open() };
  };
  const startGate = gate();
  const cancelGate = gate();
  /** The requests their caller gave up on, as `GET /path`. */
  const aborted: string[] = [];
  const next = (answers: Answer[] | undefined, fallback: Answer): Answer =>
    !answers || answers.length === 0 ? fallback : answers.length > 1 ? answers.shift()! : answers[0];

  const answerTo = async (req: TransportRequest): Promise<unknown> => {
      let answer: unknown;
      if (req.path === '/v1/workspace/uploads') {
        answer = { blob: { id: BLOB_ID }, upload: { url: 'https://storage.test/put', method: 'PUT', headers: [] } };
      } else if (req.path.startsWith('/v1/blobs/')) {
        answer = { blob: { id: BLOB_ID } };
      } else if (req.path === '/v1/office/imports') {
        if (script.holdStart) await startGate.wait;
        answer = next(script.start, job({ status: 'queued' }));
      } else if (req.path.endsWith('/cancel')) {
        if (script.holdCancel) await cancelGate.wait;
        answer = next(script.cancel, job({ status: 'cancelled' }));
      } else {
        if (script.holdRead) await new Promise(() => {});
        answer = next(script.read, job());
      }
      if (answer instanceof Error) throw answer;
      return answer;
  };
  const transport: Transport = {
    request<T>(req: TransportRequest): Promise<T> {
      requests.push({ method: req.method, path: req.path, body: req.body });
      const signal = req.signal;
      if (!signal) return answerTo(req) as Promise<T>;
      // As the real transport: an aborted request rejects, whatever the server does.
      return new Promise<T>((resolve, reject) => {
        const stop = () => {
          aborted.push(`${req.method} ${req.path}`);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (signal.aborted) return stop();
        signal.addEventListener('abort', stop, { once: true });
        void (answerTo(req) as Promise<T>).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
      });
    },
  };
  const external: FetchLike = (url, init) => {
    puts.push(url);
    if (!script.holdPut) return Promise.resolve(new Response(null, { status: 200 }));
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
  };
  const runtime: RuntimeHandle = {
    router: { auth: transport, forFeature: () => transport, external: () => external },
    setActingUser: () => {},
    resetDemo: () => {},
  };
  const calls = (method: string, path: string) =>
    requests.filter((r) => r.method === method && r.path === path);
  return {
    requests,
    puts,
    runtime,
    calls,
    aborted,
    releaseStart: startGate.open,
    releaseCancel: cancelGate.open,
    starts: () => calls('POST', '/v1/office/imports'),
    reads: () => calls('GET', `/v1/office/imports/${JOB_ID}`),
    cancels: () => calls('POST', `/v1/office/imports/${JOB_ID}/cancel`),
    blobDeletes: () => calls('DELETE', `/v1/blobs/${BLOB_ID}`),
  };
}

export async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
  });
}

export function mountDialog(
  server: ReturnType<typeof scriptedServer>,
  options: { kind?: OfficeImportKind; spaceId?: string | null } = {}
) {
  const opened: string[] = [];
  const closed: boolean[] = [];
  const kind = options.kind ?? WORD;
  const tree = (shown: OfficeImportKind | null) => (
    <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['workspace', 'office.import']}>
      <RuntimeProvider runtime={server.runtime}>
        <OfficeImportDialog
          kind={shown}
          spaceId={options.spaceId ?? null}
          onClose={() => {
            closed.push(true);
            view.rerender(tree(null));
          }}
          onOpenAsset={(id) => opened.push(id)}
        />
      </RuntimeProvider>
    </AccessProvider>
  );
  const view = render(tree(kind));
  const reopen = () => view.rerender(tree(kind));
  return { opened, closed, view, reopen };
}

export function fileNamed(name: string, size?: number): File {
  const file = new File(['file bytes'], name);
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  return file;
}

export async function pick(file: File): Promise<void> {
  fireEvent.change(screen.getByLabelText('File to import'), { target: { files: [file] } });
  await settle();
}

export async function press(name: string | RegExp): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name }));
  await settle();
}

export const dialogText = () => screen.getByRole('dialog').textContent ?? '';
