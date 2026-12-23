// A file version whose bytes were sent in parts: what the version routes refuse until the upload is
// ready, and what each side of the demo's storage knows about the other.
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { cancelBlob } from '../../api/clients/blobs';
import { createFileVersion, listFileVersions } from '../../api/clients/fileVersions';
import {
  abortMultipartUpload,
  completeMultipartUpload,
  getMultipartUpload,
  getPartUrls,
  putPart,
  startMultipartUpload,
} from '../../api/clients/multipartUploads';
import { attachWorkspaceFile } from '../../api/clients/workspaceFiles';
import { newFile, newVersion, ORG, readyVersionBlob, refusedAs, world, type Person } from './fileVersionsHarness';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

afterEach(() => {
  setSystemTime();
});

async function setup() {
  const w = world();
  const alex = await w.signIn('alex');
  const file = await newFile(alex, { filename: 'plan.pdf', text: 'aaa' });
  const { workspaceFiles } = w.store;
  const step = () => w.store.contractFixtures().advanceScheduledJobs({ orgId: ORG, kind: 'blobs.verify' });
  const figures = () => {
    const { activeBytes, reservedBytes } = workspaceFiles.storageFigures(w.store, ORG);
    return [activeBytes, reservedBytes];
  };
  const numbers = async () => (await listFileVersions(alex.transport, file.id)).data.map((version) => version.versionNumber);
  return { ...w, alex, file, workspaceFiles, step, figures, numbers };
}

async function startInParts(person: Person, sizeBytes: number): Promise<string> {
  const file = { filename: 'plan (site).pdf', contentType: 'application/pdf', sizeBytes };
  return (await startMultipartUpload(person.transport, file)).upload.blobId;
}

async function sendInParts(person: Person, text: string): Promise<string> {
  const blobId = await startInParts(person, text.length);
  const [part] = (await getPartUrls(person.transport, blobId, [1])).parts;
  const etag = await putPart(person.fetch, part.url, new Blob([text]));
  await completeMultipartUpload(person.transport, blobId, [{ partNumber: 1, etag }]);
  return blobId;
}

describe('a version from an upload in parts', () => {
  test('is 409 until the upload is ready, then takes its reserved room once', async () => {
    const { alex, file, step, figures, numbers } = await setup();
    const open = await startInParts(alex, 7);
    expect(await refusedAs(createFileVersion(alex.transport, file.id, open))).toEqual([409, 'conflict']);
    await abortMultipartUpload(alex.transport, open);
    expect(await refusedAs(createFileVersion(alex.transport, file.id, open))).toEqual([409, 'conflict']);

    const blobId = await sendInParts(alex, 'bbbbb');
    expect(await refusedAs(createFileVersion(alex.transport, file.id, blobId))).toEqual([409, 'conflict']);
    await step();
    expect(await refusedAs(createFileVersion(alex.transport, file.id, blobId))).toEqual([409, 'conflict']);
    expect(figures()).toEqual([3, 5]);
    expect(await numbers()).toEqual([1]);

    await step();
    const made = await createFileVersion(alex.transport, file.id, blobId);
    expect(made.version).toMatchObject({ versionNumber: 2, filename: 'plan (site).pdf', sizeBytes: 5 });
    expect(figures()).toEqual([8, 0]);
  });

  test('an open upload counts in full against a new version, until it is aborted or expires', async () => {
    const { alex, file, workspaceFiles, numbers } = await setup();
    workspaceFiles.orgQuotaBytes.set(ORG, 20);
    const full = [409, 'workspace_storage_limit_reached'];
    const start = () => readyVersionBlob(alex, file.id, { text: 'cccccc' });
    const open = await startInParts(alex, 15);
    expect(await refusedAs(start())).toEqual(full);
    expect(await numbers()).toEqual([1]);

    await abortMultipartUpload(alex.transport, open);
    await cancelBlob(alex.transport, await start());

    await startInParts(alex, 15);
    expect(await refusedAs(start())).toEqual(full);
    setSystemTime(new Date(Date.now() + 25 * HOUR));
    await createFileVersion(alex.transport, file.id, await start());
    expect(await numbers()).toEqual([2, 1]);
  });

  test('its blob is in use while an old version holds it', async () => {
    const { alex, file, step } = await setup();
    const blobId = await sendInParts(alex, 'bbbbb');
    await step();
    await step();
    await createFileVersion(alex.transport, file.id, blobId);
    await newVersion(alex, file.id, { text: 'ccccccc' });
    expect(await refusedAs(cancelBlob(alex.transport, blobId))).toEqual([409, 'conflict']);
    expect(await refusedAs(attachWorkspaceFile(alex.transport, { blobId }))).toEqual([409, 'conflict']);
  });

  test('retention gives its room back and ends the upload with it', async () => {
    const { alex, file, store, step, figures, numbers } = await setup();
    const blobId = await sendInParts(alex, 'bbbbb');
    await step();
    await step();
    await createFileVersion(alex.transport, file.id, blobId);
    await newVersion(alex, file.id, { text: 'ccccccc' });
    expect(figures()).toEqual([15, 0]);
    expect((await getMultipartUpload(alex.transport, blobId)).upload.state).toBe('ready');

    for (const version of store.workspaceFiles.history.past.get(file.id)!) {
      version.supersededAt = new Date(Date.parse(version.supersededAt!) - 31 * DAY).toISOString();
    }
    expect(await numbers()).toEqual([3]);
    expect(figures()).toEqual([7, 0]);
    expect(await refusedAs(getMultipartUpload(alex.transport, blobId))).toEqual([404, 'not_found']);
  });
});
