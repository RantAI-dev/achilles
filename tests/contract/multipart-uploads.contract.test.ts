// Contract for uploads in parts: the Workspace start, the four `/v1/blobs/multipart/{id}` routes of
// the person who started one, the part PUTs, and what an upload turns into. Both targets unless a
// test says server only. The server joins and checks a finished upload in the background; the demo
// does so when its test clock is advanced, so every test polls and none sleeps a fixed time.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { EVIL_ORIGIN, exec, WEB_ORIGIN } from "./fixtures.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { FILES_PATH, ORG_QUOTA_LIMIT, setOrgStorage, UPLOADS_PATH } from "./workspace-files-fixtures.ts";
import { type Space, syncOrgTuples } from "./workspace-fixtures.ts";
import { connect, type Frame } from "./ws-fixtures.ts";

// Each test signs people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(60_000);

const START_PATH = `${UPLOADS_PATH}/multipart`;
const PART_SIZE = 8_388_608;
const MAX_BYTES = 1_073_741_824;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

interface Upload {
  blobId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  state: "open" | "completing" | "verifying" | "ready" | "failed" | "aborted";
  partSizeBytes: number;
  partCount: number;
  uploadedParts: { partNumber: number; sizeBytes: number; etag: string }[];
  createdAt: string;
  expiresAt: string;
}

interface PartUrls {
  parts: { partNumber: number; url: string; sizeBytes: number }[];
  expiresAt: string;
}

const uploadPath = (id: string) => `/v1/blobs/multipart/${id}`;
const fileBody = (sizeBytes: number, extra: Record<string, unknown> = {}) => ({
  filename: "film.bin",
  contentType: "application/octet-stream",
  sizeBytes,
  ...extra,
});

/** Bytes that differ from part to part, so parts joined in another order do not compare equal. */
function patterned(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + (i >> 13)) & 0xff;
  return bytes;
}

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

function expectUpload(upload: Upload, sizeBytes: number, state: Upload["state"] | Upload["state"][]): void {
  expect(Object.keys(upload).sort()).toEqual(
    ["blobId", "contentType", "createdAt", "expiresAt", "filename", "partCount", "partSizeBytes", "sizeBytes", "state", "uploadedParts"],
  );
  expect([state].flat()).toContain(upload.state);
  expect(upload.sizeBytes).toBe(sizeBytes);
  expect(upload.partSizeBytes).toBe(PART_SIZE);
  expect(upload.partCount).toBe(Math.ceil(sizeBytes / PART_SIZE));
  expect(upload.createdAt).toMatch(TIMESTAMP);
  expect(upload.expiresAt).toMatch(TIMESTAMP);
  if (upload.state !== "open") expect(upload.uploadedParts).toEqual([]);
  expectCamelCaseKeys(upload);
}

describeContract("workspace-files", (target) => {
  const post = (who: Person, path: string, body?: unknown) =>
    api(target(), "POST", path, { cookie: who.cookie, body });
  const get = (who: Person, path: string) => api(target(), "GET", path, { cookie: who.cookie });
  const del = (who: Person, path: string) => api(target(), "DELETE", path, { cookie: who.cookie });

  async function start(who: Person, sizeBytes: number, extra: Record<string, unknown> = {}): Promise<Upload> {
    const res = await post(who, START_PATH, fileBody(sizeBytes, extra));
    return (await json<{ upload: Upload }>(res, 201)).upload;
  }

  async function read(who: Person, id: string): Promise<Upload> {
    return (await json<{ upload: Upload }>(await get(who, uploadPath(id)), 200)).upload;
  }

  async function partUrls(who: Person, id: string, partNumbers: number[]): Promise<PartUrls> {
    return json<PartUrls>(await post(who, `${uploadPath(id)}/parts`, { partNumbers }), 200);
  }

  /** PUTs the named parts of `bytes` to fresh URLs and returns each with its ETag. */
  async function sendParts(who: Person, id: string, bytes: Uint8Array, numbers: number[]) {
    const { parts } = await partUrls(who, id, numbers);
    const sent: { partNumber: number; etag: string }[] = [];
    for (const part of parts) {
      const from = (part.partNumber - 1) * PART_SIZE;
      const res = await target().external(part.url, { method: "PUT", body: bytes.slice(from, from + part.sizeBytes) });
      expect(res.status).toBe(200);
      sent.push({ partNumber: part.partNumber, etag: res.headers.get("etag") ?? "" });
    }
    return sent;
  }

  const complete = (who: Person, id: string, parts: unknown) => post(who, `${uploadPath(id)}/complete`, { parts });

  /** The upload once the background check is done with it. */
  async function settled(who: Person, id: string): Promise<Upload> {
    const deadline = Date.now() + 45_000;
    for (;;) {
      const upload = await read(who, id);
      if (upload.state !== "completing" && upload.state !== "verifying") return upload;
      if (Date.now() > deadline) throw new Error(`the upload is still ${upload.state}`);
      if (target().name === "demo") await target().fixtures.advanceScheduledJobs({ orgId: who.orgId, kind: "blobs.verify" });
      else await Bun.sleep(50);
    }
  }

  /** An upload of `bytes` that has been completed and checked. */
  async function readyUpload(who: Person, bytes: Uint8Array): Promise<Upload> {
    const upload = await start(who, bytes.length);
    const numbers = Array.from({ length: upload.partCount }, (_, i) => i + 1);
    const sent = await sendParts(who, upload.blobId, bytes, numbers);
    expect((await complete(who, upload.blobId, sent)).status).toBeLessThan(300);
    const done = await settled(who, upload.blobId);
    expect(done.state).toBe("ready");
    return done;
  }

  async function newPerson(): Promise<Person> {
    return person(target(), "member");
  }

  test("openapi.json documents the five routes", () => {
    const paths = openapi.paths as Record<string, Record<string, unknown>>;
    expect(Object.keys(paths["/v1/workspace/uploads/multipart"] ?? {})).toEqual(["post"]);
    expect(Object.keys(paths["/v1/blobs/multipart/{id}"] ?? {}).sort()).toEqual(["delete", "get"]);
    expect(Object.keys(paths["/v1/blobs/multipart/{id}/parts"] ?? {})).toEqual(["post"]);
    expect(Object.keys(paths["/v1/blobs/multipart/{id}/complete"] ?? {})).toEqual(["post"]);
  });

  test("two parts go up, are checked, become a Drive file and come down byte for byte", async () => {
    const me = await newPerson();
    const bytes = patterned(PART_SIZE + 1000);

    const sentAt = performance.now();
    const started = await post(me, START_PATH, fileBody(bytes.length, { filename: "  film.bin  " }));
    const tookMs = performance.now() - sentAt;
    expect(started.headers.get("cache-control") ?? "").toContain("no-store");
    const { upload } = await json<{ upload: Upload }>(started, 201);
    expectUpload(upload, bytes.length, "open");
    expect(upload.filename).toBe("film.bin");
    expect(upload.uploadedParts).toEqual([]);
    // The 24 hours count from the start; createdAt is stamped later in that same request.
    const shortMs = 24 * 3600 * 1000 - (Date.parse(upload.expiresAt) - Date.parse(upload.createdAt));
    expect(shortMs).toBeGreaterThanOrEqual(0);
    expect(shortMs).toBeLessThanOrEqual(Math.ceil(tookMs) + 1);

    const asked = await post(me, `${uploadPath(upload.blobId)}/parts`, { partNumbers: [1, 2] });
    expect(asked.headers.get("cache-control") ?? "").toContain("no-store");
    const urls = await json<PartUrls>(asked, 200);
    expect(Object.keys(urls).sort()).toEqual(["expiresAt", "parts"]);
    expect(urls.parts.map((part) => Object.keys(part).sort())).toEqual([
      ["partNumber", "sizeBytes", "url"],
      ["partNumber", "sizeBytes", "url"],
    ]);
    // The last part is what remains.
    expect(urls.parts.map((part) => [part.partNumber, part.sizeBytes])).toEqual([[1, PART_SIZE], [2, 1000]]);
    expect(urls.expiresAt).toMatch(TIMESTAMP);
    const ahead = Date.parse(urls.expiresAt) - Date.now();
    expect(ahead).toBeGreaterThan(800_000);
    expect(ahead).toBeLessThanOrEqual(905_000);

    const sent = await sendParts(me, upload.blobId, bytes, [1, 2]);
    const listed = await get(me, uploadPath(upload.blobId));
    expect(listed.headers.get("cache-control") ?? "").toContain("no-store");
    const open = (await json<{ upload: Upload }>(listed, 200)).upload;
    expectUpload(open, bytes.length, "open");
    expect(open.uploadedParts).toEqual([
      { partNumber: 1, sizeBytes: PART_SIZE, etag: sent[0].etag },
      { partNumber: 2, sizeBytes: 1000, etag: sent[1].etag },
    ]);

    const completed = await complete(me, upload.blobId, sent);
    expect(completed.headers.get("cache-control") ?? "").toContain("no-store");
    expectUpload((await json<{ upload: Upload }>(completed, 202)).upload, bytes.length, ["completing", "verifying"]);
    expectUpload(await settled(me, upload.blobId), bytes.length, "ready");

    const attached = await json<{ id: string; fileSummary: { sizeBytes: number } }>(
      await post(me, FILES_PATH, { blobId: upload.blobId }),
      201,
    );
    const link = await json<{ url: string }>(await get(me, `/v1/workspace/assets/${attached.id}/download`), 200);
    const file = await target().external(link.url);
    expect(file.status).toBe(200);
    const down = new Uint8Array(await file.arrayBuffer());
    expect(down.length).toBe(bytes.length);
    expect(sha256(down)).toBe(sha256(bytes));
  });

  test("a file of one part takes one part and may be smaller than a part", async () => {
    const me = await newPerson();
    const done = await readyUpload(me, patterned(3));
    expect(done.partCount).toBe(1);
  });

  test("part numbers are 1 to 100 different ones of the upload, answered in the asked order", async () => {
    const me = await newPerson();
    const size = 101 * PART_SIZE;
    const upload = await start(me, size);
    expect(upload.partCount).toBe(101);
    const path = `${uploadPath(upload.blobId)}/parts`;

    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect((await partUrls(me, upload.blobId, hundred)).parts).toHaveLength(100);
    expect((await partUrls(me, upload.blobId, [101, 1, 2])).parts.map((part) => part.partNumber)).toEqual([101, 1, 2]);

    for (const partNumbers of [[], [...hundred, 101], [1, 1], [0], [102], [-1], [1.5], "1"]) {
      await expectErrorEnvelope(await post(me, path, { partNumbers }), "invalid_request");
    }
    await expectErrorEnvelope(await post(me, path, { partNumbers: [1], extra: true }), "invalid_request");
  });

  test("complete refuses a wrong list, and a part storage does not hold as named; GET says what is there", async () => {
    const me = await newPerson();
    const bytes = patterned(PART_SIZE + 10);
    const { blobId } = await start(me, bytes.length);
    const [first] = await sendParts(me, blobId, bytes, [1]);
    const second = { partNumber: 2, etag: '"0123456789abcdef"' };

    for (const parts of [
      [],
      [first],
      [second, first],
      [first, { ...second, partNumber: 3 }],
      [first, { partNumber: 2, etag: "not hex" }],
      [first, { partNumber: 2 }],
    ]) {
      await expectErrorEnvelope(await complete(me, blobId, parts), "invalid_request");
    }

    await expectErrorEnvelope(await complete(me, blobId, [first, second]), "conflict");
    expect((await read(me, blobId)).uploadedParts.map((part) => part.partNumber)).toEqual([1]);

    const sent = await sendParts(me, blobId, bytes, [2]);
    await expectErrorEnvelope(
      await complete(me, blobId, [{ partNumber: 1, etag: '"00000000000000000000000000000000"' }, sent[0]]),
      "conflict",
    );
    const after = await read(me, blobId);
    expect(after.state).toBe("open");
    expect(after.uploadedParts.map((part) => part.etag)).toEqual([first.etag, sent[0].etag]);

    // An ETag without its quotes is the same ETag.
    const bare = [first, sent[0]].map((part) => ({ ...part, etag: part.etag.replaceAll('"', "") }));
    expect((await complete(me, blobId, bare)).status).toBe(202);
  });

  test("complete asked again answers the upload as it stands", async () => {
    const me = await newPerson();
    const bytes = patterned(5);
    const { blobId } = await start(me, bytes.length);
    const sent = await sendParts(me, blobId, bytes, [1]);
    expect((await complete(me, blobId, sent)).status).toBe(202);

    const again = await complete(me, blobId, sent);
    const { upload } = (await again.json()) as { upload: Upload };
    expectUpload(upload, bytes.length, ["completing", "verifying", "ready"]);
    expect(again.status).toBe(upload.state === "ready" ? 200 : 202);

    expect((await settled(me, blobId)).state).toBe("ready");
    const ready = await complete(me, blobId, sent);
    expectUpload((await json<{ upload: Upload }>(ready, 200)).upload, bytes.length, "ready");
  });

  test("a settled upload answers complete before the list of parts is judged", async () => {
    const me = await newPerson();
    const done = await readyUpload(me, patterned(5));
    const asked = await complete(me, done.blobId, []);
    expect((await json<{ upload: Upload }>(asked, 200)).upload.state).toBe("ready");

    const gone = await start(me, 5);
    expect((await del(me, uploadPath(gone.blobId))).status).toBe(204);
    await expectErrorEnvelope(await complete(me, gone.blobId, []), "conflict");
  });

  test("complete of an aborted upload is a conflict", async () => {
    const me = await newPerson();
    const { blobId } = await start(me, 5);
    const sent = await sendParts(me, blobId, patterned(5), [1]);
    expect((await del(me, uploadPath(blobId))).status).toBe(204);
    await expectErrorEnvelope(await complete(me, blobId, sent), "conflict");
    await expectErrorEnvelope(await post(me, `${uploadPath(blobId)}/parts`, { partNumbers: [1] }), "conflict");
  });

  test("complete while completing, verifying, failed or expired, held there in the database", async () => {
    // Server only: the server leaves these states in its own time, so the test writes them.
    if (target().name !== "server") return;
    const me = await newPerson();
    const park = async (state: string): Promise<{ blobId: string; sent: unknown }> => {
      const { blobId } = await start(me, 5);
      const sent = await sendParts(me, blobId, patterned(5), [1]);
      await exec(
        "UPDATE blob_multipart_uploads SET state = $2, next_verify_at = now() + interval '1 hour' WHERE blob_id = $1",
        blobId,
        state,
      );
      return { blobId, sent };
    };

    for (const state of ["completing", "verifying"] as const) {
      const { blobId, sent } = await park(state);
      const res = await complete(me, blobId, sent);
      expect((await json<{ upload: Upload }>(res, 202)).upload.state).toBe(state);
      await expectErrorEnvelope(await del(me, uploadPath(blobId)), "conflict");
      await expectErrorEnvelope(await post(me, `${uploadPath(blobId)}/parts`, { partNumbers: [1] }), "conflict");
    }

    const failed = await park("failed");
    await expectErrorEnvelope(await complete(me, failed.blobId, failed.sent), "conflict");
    await expectErrorEnvelope(await del(me, uploadPath(failed.blobId)), "conflict");

    const expired = await park("open");
    await exec("UPDATE blob_multipart_uploads SET expires_at = now() - interval '1 second' WHERE blob_id = $1", expired.blobId);
    await expectErrorEnvelope(await complete(me, expired.blobId, expired.sent), "conflict");
    await expectErrorEnvelope(await post(me, `${uploadPath(expired.blobId)}/parts`, { partNumbers: [1] }), "conflict");
  });

  test("abort is 204 twice on an open upload and a conflict after complete", async () => {
    const me = await newPerson();
    const open = await start(me, 5);
    expect((await del(me, uploadPath(open.blobId))).status).toBe(204);
    expect((await del(me, uploadPath(open.blobId))).status).toBe(204);
    expectUpload(await read(me, open.blobId), 5, "aborted");

    const done = await readyUpload(me, patterned(5));
    await expectErrorEnvelope(await del(me, uploadPath(done.blobId)), "conflict");
  });

  test("another member, another organization and an unknown id are one 404 on all four id routes", async () => {
    const org = await orgWithRoles(target());
    const stranger = await person(target(), "owner");
    const { blobId } = await start(org.member, 5);
    const routes = (id: string): [string, string, unknown?][] => [
      ["GET", uploadPath(id)],
      ["DELETE", uploadPath(id)],
      ["POST", `${uploadPath(id)}/parts`, { partNumbers: [1] }],
      ["POST", `${uploadPath(id)}/complete`, { parts: [{ partNumber: 1, etag: "ab" }] }],
    ];
    const bodies = new Map<string, Set<string>>();
    for (const [who, id] of [
      [org.owner, blobId],
      [org.admin, blobId],
      [stranger, blobId],
      [org.member, Bun.randomUUIDv7()],
    ] as const) {
      for (const [method, path, body] of routes(id)) {
        const res = await api(target(), method, path, { cookie: who.cookie, body });
        const { error } = await expectErrorEnvelope(res, "not_found");
        const key = `${method} ${path.replace(id, "{id}")}`;
        const { requestId: _, ...same } = error;
        bodies.set(key, (bodies.get(key) ?? new Set()).add(JSON.stringify(same)));
      }
    }
    expect(bodies.size).toBe(4);
    for (const [key, seen] of bodies) expect(seen.size, key).toBe(1);
    expect((await read(org.member, blobId)).state).toBe("open");
  });

  test("a body of the wrong shape is 400 for everyone; a rule of the upload is 404 to someone else", async () => {
    const org = await orgWithRoles(target());
    const { blobId } = await start(org.member, 5);
    const parts = `${uploadPath(blobId)}/parts`;
    const done = `${uploadPath(blobId)}/complete`;
    const named = { partNumber: 1, etag: "ab" };
    const misshapen: [string, unknown][] = [
      [parts, {}],
      [parts, { partNumbers: [1], extra: true }],
      [parts, { partNumbers: "1" }],
      [parts, { partNumbers: [1.5] }],
      [parts, { partNumbers: [-1] }],
      [parts, { partNumbers: [2 ** 32] }],
      [done, {}],
      [done, { parts: [named], extra: true }],
      [done, { parts: "1" }],
      [done, { parts: [1] }],
      [done, { parts: [{ ...named, extra: true }] }],
      [done, { parts: [{ partNumber: "1", etag: "ab" }] }],
      [done, { parts: [{ partNumber: -1, etag: "ab" }] }],
      [done, { parts: [{ partNumber: 1, etag: 5 }] }],
      [done, { parts: [{ partNumber: 1 }] }],
    ];
    for (const [path, body] of misshapen) {
      for (const who of [org.member, org.owner]) {
        const res = await post(who, path, body);
        expect(res.status, `${path} ${JSON.stringify(body)}`).toBe(400);
        await expectErrorEnvelope(res, "invalid_request");
      }
    }
    const againstTheUpload: [string, unknown][] = [
      [parts, { partNumbers: [] }],
      [parts, { partNumbers: [0] }],
      [parts, { partNumbers: [2] }],
      [parts, { partNumbers: [1, 1] }],
      [done, { parts: [] }],
      [done, { parts: [{ ...named, partNumber: 2 }] }],
      [done, { parts: [{ ...named, etag: "not hex" }] }],
    ];
    for (const [path, body] of againstTheUpload) {
      const own = await post(org.member, path, body);
      expect(own.status, `own ${path} ${JSON.stringify(body)}`).toBe(400);
      const res = await post(org.owner, path, body);
      expect(res.status, `other ${path} ${JSON.stringify(body)}`).toBe(404);
      await expectErrorEnvelope(res, "not_found");
    }
  });

  test("a start is allowed exactly where a single upload to Drive is", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = async (body: Record<string, unknown>) =>
      (await json<Space>(await post(org.owner, "/v1/workspace/spaces", body), 201)).id;
    const editable = await space({ name: "Editable", visibility: "company", defaultAccess: "edit" });
    const readOnly = await space({ name: "Read only", visibility: "company", defaultAccess: "view" });
    const hidden = await space({ name: "Hidden", visibility: "private", managerIds: [org.owner.userId] });

    const cases: [Person, string | undefined, number][] = [
      [org.member, undefined, 201],
      [org.member, editable, 201],
      [org.member, readOnly, 403],
      [org.member, hidden, 404],
      [org.member, Bun.randomUUIDv7(), 404],
      [org.guest, undefined, 403],
    ];
    for (const [who, spaceId, status] of cases) {
      const res = await post(who, START_PATH, fileBody(5, { spaceId }));
      expect(res.status, `parts ${who.userId} ${spaceId}`).toBe(status);
      if (status === 403) await expectErrorEnvelope(res, "permission_denied");
      if (status === 404) await expectErrorEnvelope(res, "not_found");
      const single = await post(who, UPLOADS_PATH, fileBody(5, { spaceId, sha256: "a".repeat(64) }));
      expect(single.status, `single ${who.userId} ${spaceId}`).toBe(status);
    }
    await expectErrorEnvelope(await post(org.member, START_PATH, fileBody(5, { spaceId: "nope" })), "invalid_request");
  });

  test("a start refuses bad fields, a size above the limit and a full quota", async () => {
    const me = await newPerson();
    for (const body of [
      fileBody(0),
      fileBody(1.5),
      fileBody(5, { filename: "a/b" }),
      fileBody(5, { contentType: "text" }),
      fileBody(5, { sha256: "a".repeat(64) }),
      { filename: "a.bin", contentType: "text/plain" },
    ]) {
      await expectErrorEnvelope(await post(me, START_PATH, body), "invalid_request");
    }
    await expectErrorEnvelope(await post(me, START_PATH, fileBody(MAX_BYTES + 1)), "payload_too_large");
    expect((await start(me, MAX_BYTES)).partCount).toBe(128);

    await setOrgStorage(target(), me.orgId, ORG_QUOTA_LIMIT, 0, 0);
    await expectErrorEnvelope(await post(me, START_PATH, fileBody(1)), "workspace_storage_limit_reached");
  });

  test("the 21st open upload is refused until one is aborted", async () => {
    const me = await newPerson();
    const first = await start(me, 1);
    for (let i = 1; i < 20; i += 1) await start(me, 1);
    const refused = await post(me, START_PATH, fileBody(1));
    expect(refused.headers.get("retry-after")).toBe("60");
    await expectErrorEnvelope(refused, "rate_limited");
    expect((await del(me, uploadPath(first.blobId))).status).toBe(204);
    await start(me, 1);
  });

  test("the single-upload routes refuse an unfinished upload", async () => {
    const me = await newPerson();
    const { blobId } = await start(me, 5);
    await expectErrorEnvelope(await get(me, `/v1/blobs/${blobId}`), "conflict");
    await expectErrorEnvelope(await post(me, `/v1/blobs/${blobId}/complete`), "conflict");
    await expectErrorEnvelope(await get(me, `/v1/blobs/${blobId}/download`), "conflict");
  });

  test("multipart is never read as a blob id", async () => {
    const me = await newPerson();
    await expectErrorEnvelope(await get(me, "/v1/blobs/multipart"), "not_found");
    await expectErrorEnvelope(await del(me, "/v1/blobs/multipart"), "not_found");
    const body = await expectErrorEnvelope(await get(me, uploadPath("not-a-uuid")), "invalid_request");
    expect((body.error.errors ?? []).map((e) => e.field)).toEqual(["id"]);
  });

  test("bodies are limited to 128 KiB for complete and 16 KiB for the other two", async () => {
    const me = await newPerson();
    const { blobId } = await start(me, 5);
    const padded = (path: string, body: unknown, bytes: number) =>
      api(target(), "POST", path, { cookie: me.cookie, rawBody: JSON.stringify(body).padEnd(bytes, " ") });
    const parts = { parts: [{ partNumber: 1, etag: "ab" }] };
    const routes: [string, unknown, number][] = [
      [START_PATH, fileBody(5), 16 * 1024],
      [`${uploadPath(blobId)}/parts`, { partNumbers: [1] }, 16 * 1024],
      [`${uploadPath(blobId)}/complete`, parts, 128 * 1024],
    ];
    for (const [path, body, limit] of routes) {
      expect((await padded(path, body, limit)).status, path).not.toBe(413);
      await expectErrorEnvelope(await padded(path, body, limit + 1), "payload_too_large");
    }
  });

  test("every route needs a session", async () => {
    const id = Bun.randomUUIDv7();
    for (const [method, path, body] of [
      ["POST", START_PATH, fileBody(5)],
      ["POST", `${uploadPath(id)}/parts`, { partNumbers: [1] }],
      ["POST", `${uploadPath(id)}/complete`, { parts: [] }],
      ["GET", uploadPath(id)],
      ["DELETE", uploadPath(id)],
    ] as const) {
      await expectErrorEnvelope(await api(target(), method, path, { body }), "unauthenticated");
    }
  });

  test("a write from another origin is refused", async () => {
    // Server only: the demo door has no second origin to speak of.
    if (target().name !== "server") return;
    const me = await newPerson();
    const { blobId } = await start(me, 5);
    for (const [method, path] of [
      ["POST", START_PATH],
      ["POST", `${uploadPath(blobId)}/parts`],
      ["POST", `${uploadPath(blobId)}/complete`],
      ["DELETE", uploadPath(blobId)],
    ]) {
      const res = await target().fetch(path, {
        method,
        headers: { origin: EVIL_ORIGIN, cookie: `achilles_session=${me.cookie}` },
      });
      await expectErrorEnvelope(res, "permission_denied");
    }
    expect((await read(me, blobId)).state).toBe("open");
  });

  test("blob.verified reaches the uploader's socket and no other member's", async () => {
    // Server only: the demo has one event bus for the whole tab.
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const mine = await connect(target(), org.member, WEB_ORIGIN);
    const theirs = await connect(target(), org.owner, WEB_ORIGIN);
    const verified = (frame: Frame) =>
      frame.type === "event" && (frame.event as { type: string }).type === "blob.verified";
    const blobOf = (frame: Frame) => (frame.event as { data: { blobId: string } }).data;
    try {
      const first = await readyUpload(org.member, patterned(5));
      expect(blobOf(await mine.next(verified, 15_000))).toEqual({ blobId: first.blobId });
      // Their own event comes after mine, so mine would be here by now had it been sent to them.
      const second = await readyUpload(org.owner, patterned(6));
      expect(blobOf(await theirs.next(verified, 15_000))).toEqual({ blobId: second.blobId });
      expect(theirs.frames.filter(verified)).toEqual([]);
    } finally {
      mine.close();
      theirs.close();
    }
  });

  test("/me names the limit of an upload in parts", async () => {
    const me = await newPerson();
    const body = await json<{ maxMultipartUploadBytes: number | null }>(await get(me, "/v1/auth/me"), 200);
    expect(body.maxMultipartUploadBytes).toBe(MAX_BYTES);
  });
});

describe("uploads in parts contract", () => {
  test("the demo and the server name one part size", async () => {
    const { PART_SIZE_BYTES, MAX_MULTIPART_BYTES } = await import("../../apps/web/src/demo/multipartStore.ts");
    expect(PART_SIZE_BYTES).toBe(PART_SIZE);
    expect(MAX_MULTIPART_BYTES).toBe(MAX_BYTES);
  });
});
