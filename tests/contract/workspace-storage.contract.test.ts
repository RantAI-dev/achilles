// Contract for the Workspace storage read behind the web quota bar, and the file summary on
// asset rows that lets the Drive grid show size, type and thumbnail without one GET per file.
// Server target only. Written before the build; do not edit to make them pass. The Trash case
// (bytes moving from active to trash) is added once Trash ships (W4-2d).
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import {
  ASSETS_PATH,
  attachedFile,
  bytesOf,
  createAssetAs,
  expectCreatedUpload,
  freshOrg,
  initUpload,
  ORG_QUOTA_LIMIT,
  putThumbnail,
  webpBytes,
  jpegBytes,
} from "./workspace-files-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

const STORAGE_PATH = "/v1/workspace/storage";

interface Storage {
  usedBytes: number;
  activeBytes: number;
  trashBytes: number;
  limitBytes: number;
}

interface FileSummary {
  sizeBytes: number;
  contentType: string;
  hasThumbnail: boolean;
}

type Row = { id: string; fileSummary: FileSummary | null };

describeContract("workspace-storage", (target) => {
  async function storageOf(caller: Person): Promise<Storage> {
    return json<Storage>(await api(target(), "GET", STORAGE_PATH, { cookie: caller.cookie }), 200);
  }

  async function myDriveRow(caller: Person, id: string): Promise<Row> {
    const page = await json<{ data: Row[] }>(
      await api(target(), "GET", `${ASSETS_PATH}?view=my_drive`, { cookie: caller.cookie }),
      200,
    );
    const row = page.data.find((candidate) => candidate.id === id);
    expect(row, "the asset is in the caller's My Drive list").toBeDefined();
    return row as Row;
  }

  test("signed out is 401 unauthenticated; a guest is 403 permission_denied", async () => {
    const org = await freshOrg(target());
    await expectErrorEnvelope(await api(target(), "GET", STORAGE_PATH), "unauthenticated");
    await expectErrorEnvelope(await api(target(), "GET", STORAGE_PATH, { cookie: org.guest.cookie }), "permission_denied");
  });

  test("a member of a fresh org reads exactly these four numbers: nothing used, the configured limit", async () => {
    const org = await freshOrg(target());
    const storage = await storageOf(org.member);
    expect(Object.keys(storage).sort()).toEqual(["activeBytes", "limitBytes", "trashBytes", "usedBytes"]);
    expect(storage).toEqual({ usedBytes: 0, activeBytes: 0, trashBytes: 0, limitBytes: ORG_QUOTA_LIMIT });
    expect(await storageOf(org.owner)).toEqual(storage);
  });

  test("an attached file adds its size to active and used bytes of its own org only", async () => {
    const org = await freshOrg(target());
    const outsider = await freshOrg(target());
    const bytes = bytesOf("quarterly numbers");

    await attachedFile(target(), org.member, { filename: "numbers.txt", contentType: "text/plain", bytes });

    const after = await storageOf(org.owner);
    expect(after.activeBytes).toBe(bytes.length);
    expect(after.trashBytes).toBe(0);
    expect(after.usedBytes).toBe(bytes.length);
    expect(await storageOf(outsider.member)).toEqual({
      usedBytes: 0,
      activeBytes: 0,
      trashBytes: 0,
      limitBytes: ORG_QUOTA_LIMIT,
    });
  });

  test("a pending upload counts in used bytes but not in active bytes", async () => {
    const org = await freshOrg(target());
    const bytes = bytesOf("not attached yet");
    await expectCreatedUpload(
      await initUpload(target(), org.member, { filename: "draft.txt", contentType: "text/plain", bytes }),
      org.orgId,
    );

    const storage = await storageOf(org.member);
    expect(storage.activeBytes).toBe(0);
    expect(storage.usedBytes).toBe(bytes.length);
  });

  test("list rows carry a file summary for a file and null for any other kind", async () => {
    const org = await freshOrg(target());
    const bytes = jpegBytes(800, 600);
    const file = await attachedFile(target(), org.member, { filename: "photo.jpg", contentType: "image/jpeg", bytes });
    const doc = await createAssetAs(target(), org.member, { kind: "doc", title: "Plan" });

    expect((await myDriveRow(org.member, file.id)).fileSummary).toEqual({
      sizeBytes: bytes.length,
      contentType: "image/jpeg",
      hasThumbnail: false,
    });
    expect((await myDriveRow(org.member, doc.id)).fileSummary).toBeNull();

    await json(await putThumbnail(target(), org.member, file.id, webpBytes(320, 240), "image/webp"), 200);
    expect((await myDriveRow(org.member, file.id)).fileSummary?.hasThumbnail).toBe(true);
  });
});
