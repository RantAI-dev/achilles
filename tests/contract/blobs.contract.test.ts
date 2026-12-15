// Contract for W1-5 blobs: presigned upload to a staging key, server-side verification on complete,
// presigned download, tenancy, guest isolation and the permission checks. scripts/contract.sh starts
// the server with ACHILLES_S3_ENDPOINT and ACHILLES_S3_PUBLIC_ENDPOINT both set to TEST_S3_ENDPOINT,
// the TEST_S3_* bucket and keys, and the default blob limits (upload URL 900 s, download URL 300 s,
// 26214400 bytes at most). Grants are written straight into permission_tuples, the way fixtures.ts
// writes users, because no grant endpoint exists yet.
// Written by the lead before the build; do not edit to make them pass.
import { describe, expect, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { createOrg, createUser, exec, freshIp, PASSWORD, WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";

const COOKIE = "achilles_session";
const MAX_SIZE = 26_214_400;

interface BlobResource {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  status: "pending" | "ready";
  createdAt: string;
  uploadedAt: string | null;
  expiresAt: string;
}

interface Created {
  blob: BlobResource;
  upload: { method: string; url: string; headers: { name: string; value: string }[]; expiresAt: string };
}

interface Downloaded {
  blob: BlobResource;
  download: { method: string; url: string; expiresAt: string };
}

interface Person {
  cookie: string;
  userId: string;
  orgId: string;
}

interface Call {
  cookie?: string;
  origin?: string;
  body?: unknown;
}

function call(target: ContractTarget, method: string, path: string, opts: Call = {}): Promise<Response> {
  const headers: Record<string, string> = { "x-forwarded-for": freshIp() };
  if (opts.cookie !== undefined) headers.cookie = `${COOKIE}=${opts.cookie}`;
  if (opts.origin !== undefined) headers.origin = opts.origin;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  return target.fetch(path, { method, headers, body });
}

async function signIn(target: ContractTarget, opts: { orgId?: string; role?: string } = {}): Promise<Person> {
  const user = await createUser(opts);
  const res = await call(target, "POST", "/v1/auth/login", { body: { email: user.email, password: PASSWORD } });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith(`${COOKIE}=`));
  if (!line) throw new Error("login set no session cookie");
  return { cookie: line.slice(COOKIE.length + 1).split(";")[0], userId: user.userId, orgId: user.orgId };
}

/** POST requests carry the web origin, as the browser would; the Origin guard rejects them otherwise. */
function post(target: ContractTarget, who: Person, path: string, body?: unknown): Promise<Response> {
  return call(target, "POST", path, { cookie: who.cookie, origin: WEB_ORIGIN, body });
}

function get(target: ContractTarget, who: Person, path: string): Promise<Response> {
  return call(target, "GET", path, { cookie: who.cookie });
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** RFC 5987 attr-char stays as is; every other UTF-8 byte becomes %XX in upper case. */
function rfc5987(value: string): string {
  let out = "";
  for (const byte of bytesOf(value)) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9!#$&+\-.^_`|~]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function disposition(filename: string): string {
  const fallback = Array.from(filename, (ch) => (/[A-Za-z0-9._ -]/.test(ch) ? ch : "_")).join("");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${rfc5987(filename)}`;
}

function expectBlob(blob: BlobResource): void {
  expect(Object.keys(blob).sort()).toEqual(
    ["contentType", "createdAt", "expiresAt", "filename", "id", "sha256", "sizeBytes", "status", "uploadedAt"].sort(),
  );
  expect(blob.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(blob.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(blob.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  expect(blob.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  if (blob.status === "ready") expect(blob.uploadedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  else expect(blob.uploadedAt).toBeNull();
  expectCamelCaseKeys(blob);
}

interface NewBlob {
  filename?: string;
  contentType?: string;
  bytes?: Uint8Array;
}

async function createBlob(target: ContractTarget, who: Person, opts: NewBlob = {}): Promise<Created & { bytes: Uint8Array }> {
  const bytes = opts.bytes ?? bytesOf(`hello ${crypto.randomUUID()}`);
  const res = await post(target, who, "/v1/blobs", {
    filename: opts.filename ?? "notes.txt",
    contentType: opts.contentType ?? "text/plain",
    sizeBytes: bytes.length,
    sha256: sha256Hex(bytes),
  });
  expect(res.status).toBe(201);
  return { ...((await res.json()) as Created), bytes };
}

/** PUTs `body` to the presigned URL with exactly the headers the server returned, plus overrides. */
function upload(created: Created, body: Uint8Array, override: Record<string, string> = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  for (const h of created.upload.headers) headers[h.name] = h.value;
  return fetch(created.upload.url, { method: "PUT", headers: { ...headers, ...override }, body });
}

async function uploaded(target: ContractTarget, who: Person, opts: NewBlob = {}): Promise<Created & { bytes: Uint8Array }> {
  const created = await createBlob(target, who, opts);
  expect((await upload(created, created.bytes)).status).toBe(200);
  const res = await post(target, who, `/v1/blobs/${created.blob.id}/complete`);
  expect(res.status).toBe(200);
  return created;
}

async function grant(orgId: string, blobId: string, relation: string, subjectType: string, subjectId: string, subjectRelation: string | null = null): Promise<void> {
  await exec(
    "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) VALUES ($1, $2, 'blob', $3, $4, $5, $6, $7)",
    Bun.randomUUIDv7(),
    orgId,
    blobId,
    relation,
    subjectType,
    subjectId,
    subjectRelation,
  );
}

// The same normalization the server applies: lowercase, default port dropped, no trailing slash.
const S3_ENDPOINT = process.env.TEST_S3_ENDPOINT ? new URL(process.env.TEST_S3_ENDPOINT).origin : "";
const S3_BUCKET = process.env.TEST_S3_BUCKET ?? "";

describeContract("blobs", (target) => {
  test("openapi.json documents the blob paths", () => {
    expect(Object.keys(openapi.paths)).toEqual(
      expect.arrayContaining(["/v1/blobs", "/v1/blobs/{id}", "/v1/blobs/{id}/complete", "/v1/blobs/{id}/download"]),
    );
  });

  describe("round trip", () => {
    test("create returns a pending blob and a presigned PUT to the staging key on the public endpoint", async () => {
      const me = await signIn(target());
      const bytes = bytesOf("hello world");
      const res = await post(target(), me, "/v1/blobs", {
        filename: "  résumé (1).txt  ",
        contentType: "Text/Plain",
        sizeBytes: bytes.length,
        sha256: sha256Hex(bytes).toUpperCase(),
      });
      expect(res.status).toBe(201);
      expect(res.headers.get("cache-control") ?? "").toContain("no-store");
      const body = (await res.json()) as Created;
      expect(Object.keys(body).sort()).toEqual(["blob", "upload"]);
      expectBlob(body.blob);
      expect(body.blob.status).toBe("pending");
      expect(body.blob.filename).toBe("résumé (1).txt");
      expect(body.blob.contentType).toBe("text/plain");
      expect(body.blob.sizeBytes).toBe(11);
      expect(body.blob.sha256).toBe(sha256Hex(bytes));

      expect(body.upload.method).toBe("PUT");
      expect(body.upload.expiresAt).toBe(body.blob.expiresAt);
      const ttl = Date.parse(body.upload.expiresAt) - Date.parse(body.blob.createdAt);
      expect(ttl).toBeGreaterThanOrEqual(899_000);
      expect(ttl).toBeLessThanOrEqual(901_000);
      expect(body.upload.url.startsWith(`${S3_ENDPOINT}/${S3_BUCKET}/uploads/${me.orgId}/${body.blob.id}?`)).toBe(true);
      const query = new URL(body.upload.url).searchParams;
      expect(query.get("X-Amz-Expires")).toBe("900");
      expect(query.get("X-Amz-SignedHeaders")).toBe("content-disposition;content-length;content-type;host;x-amz-checksum-sha256");
      expect(body.upload.headers).toEqual([
        { name: "Content-Type", value: "text/plain" },
        { name: "Content-Disposition", value: disposition("résumé (1).txt") },
        { name: "x-amz-checksum-sha256", value: Buffer.from(sha256Hex(bytes), "hex").toString("base64") },
      ]);
      expectCamelCaseKeys(body);
    });

    test("upload, complete and download return the exact bytes with the stored headers", async () => {
      const me = await signIn(target());
      const created = await createBlob(target(), me, { filename: "report.html", contentType: "text/html" });
      expect((await upload(created, created.bytes)).status).toBe(200);

      const pending = await get(target(), me, `/v1/blobs/${created.blob.id}`);
      expect(pending.status).toBe(200);
      expect(((await pending.json()) as { blob: BlobResource }).blob.status).toBe("pending");

      const done = await post(target(), me, `/v1/blobs/${created.blob.id}/complete`);
      expect(done.status).toBe(200);
      const ready = ((await done.json()) as { blob: BlobResource }).blob;
      expectBlob(ready);
      expect(ready.status).toBe("ready");

      const res = await get(target(), me, `/v1/blobs/${created.blob.id}/download`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control") ?? "").toContain("no-store");
      const body = (await res.json()) as Downloaded;
      expect(Object.keys(body).sort()).toEqual(["blob", "download"]);
      expect(body.download.method).toBe("GET");
      const params = new URL(body.download.url).searchParams;
      expect(params.get("X-Amz-Expires")).toBe("300");
      // SeaweedFS ignores these overrides and serves the stored headers; AWS S3 honours them.
      expect(params.get("response-content-type")).toBe("application/octet-stream");
      expect(params.get("response-content-disposition")).toBe(disposition("report.html"));
      expect(body.download.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      const ahead = Date.parse(body.download.expiresAt) - Date.now();
      expect(ahead).toBeGreaterThan(240_000);
      expect(ahead).toBeLessThanOrEqual(305_000);
      expect(body.download.url.startsWith(`${S3_ENDPOINT}/${S3_BUCKET}/blobs/${me.orgId}/${created.blob.id}/`)).toBe(true);
      expectCamelCaseKeys(body);

      const file = await fetch(body.download.url);
      expect(file.status).toBe(200);
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(created.bytes);
      expect(file.headers.get("content-type")).toBe("application/octet-stream");
      expect(file.headers.get("content-disposition")).toBe(disposition("report.html"));
    });

    test("completing a ready blob again returns it unchanged", async () => {
      const me = await signIn(target());
      const created = await uploaded(target(), me);
      const first = await get(target(), me, `/v1/blobs/${created.blob.id}`);
      const again = await post(target(), me, `/v1/blobs/${created.blob.id}/complete`);
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual(await first.json());
    });

    test("re-using the upload URL after complete does not change what is downloaded", async () => {
      const me = await signIn(target());
      const created = await uploaded(target(), me);
      const other = bytesOf("X".repeat(created.bytes.length));
      expect((await upload(created, other)).status).toBe(200);
      const res = await get(target(), me, `/v1/blobs/${created.blob.id}/download`);
      const file = await fetch(((await res.json()) as Downloaded).download.url);
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(created.bytes);
    });
  });

  describe("integrity", () => {
    test("the store rejects a body of another length or another content type", async () => {
      const me = await signIn(target());
      const created = await createBlob(target(), me);
      expect((await upload(created, bytesOf("short"))).status).toBe(403);
      expect((await upload(created, created.bytes, { "Content-Type": "image/png" })).status).toBe(403);
    });

    test("a body of the right length with another hash is 409 and the blob stays pending", async () => {
      const me = await signIn(target());
      const created = await createBlob(target(), me);
      expect((await upload(created, bytesOf("Z".repeat(created.bytes.length)))).status).toBe(200);
      await expectErrorEnvelope(await post(target(), me, `/v1/blobs/${created.blob.id}/complete`), "conflict");
      const res = await get(target(), me, `/v1/blobs/${created.blob.id}`);
      expect(((await res.json()) as { blob: BlobResource }).blob.status).toBe("pending");
    });

    test("complete before any upload is 409", async () => {
      const me = await signIn(target());
      const created = await createBlob(target(), me);
      await expectErrorEnvelope(await post(target(), me, `/v1/blobs/${created.blob.id}/complete`), "conflict");
    });

    test("complete after the upload deadline is 409, even with the object in place", async () => {
      const me = await signIn(target());
      const created = await createBlob(target(), me);
      expect((await upload(created, created.bytes)).status).toBe(200);
      await exec("UPDATE blobs SET expires_at = now() - interval '1 second' WHERE id = $1", created.blob.id);
      await expectErrorEnvelope(await post(target(), me, `/v1/blobs/${created.blob.id}/complete`), "conflict");
    });

    test("download of a pending blob is 409", async () => {
      const me = await signIn(target());
      const created = await createBlob(target(), me);
      await expectErrorEnvelope(await get(target(), me, `/v1/blobs/${created.blob.id}/download`), "conflict");
    });
  });

  describe("validation", () => {
    test("every invalid field is reported in one 400", async () => {
      const me = await signIn(target());
      const res = await post(target(), me, "/v1/blobs", {
        filename: "a/b",
        contentType: "text plain",
        sizeBytes: 0,
        sha256: "abc",
      });
      const body = await expectErrorEnvelope(res, "invalid_request");
      const fields = (body.error.errors ?? []).map((e) => e.field).sort();
      expect(fields).toEqual(["/contentType", "/filename", "/sha256", "/sizeBytes"]);
    });

    test("bad filenames, content types, sizes and hashes are 400", async () => {
      const me = await signIn(target());
      const good = { filename: "a.txt", contentType: "text/plain", sizeBytes: 1, sha256: "a".repeat(64) };
      const cases: [string, unknown][] = [
        ["filename", ""],
        ["filename", "   "],
        ["filename", "x".repeat(256)],
        ["filename", "a\\b"],
        ["filename", "a\u0007b"],
        ["contentType", "text"],
        ["contentType", "text/plain; charset=utf-8"],
        ["contentType", "/plain"],
        ["sizeBytes", -1],
        ["sizeBytes", 1.5],
        ["sha256", "g".repeat(64)],
        ["sha256", "a".repeat(63)],
      ];
      for (const [field, value] of cases) {
        const res = await post(target(), me, "/v1/blobs", { ...good, [field]: value });
        expect(res.status, `${field}=${JSON.stringify(value)}`).toBe(400);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_request");
      }
      expect((await post(target(), me, "/v1/blobs", { ...good, filename: "x".repeat(255) })).status).toBe(201);
    });

    test("an unknown or missing field is 400", async () => {
      const me = await signIn(target());
      const good = { filename: "a.txt", contentType: "text/plain", sizeBytes: 1, sha256: "a".repeat(64) };
      await expectErrorEnvelope(await post(target(), me, "/v1/blobs", { ...good, orgId: me.orgId }), "invalid_request");
      const { sha256: _, ...missing } = good;
      await expectErrorEnvelope(await post(target(), me, "/v1/blobs", missing), "invalid_request");
    });

    test("a size above the maximum is 413 and exactly the maximum is accepted", async () => {
      const me = await signIn(target());
      const body = { filename: "big.bin", contentType: "application/octet-stream", sha256: "b".repeat(64) };
      await expectErrorEnvelope(await post(target(), me, "/v1/blobs", { ...body, sizeBytes: MAX_SIZE + 1 }), "payload_too_large");
      expect((await post(target(), me, "/v1/blobs", { ...body, sizeBytes: MAX_SIZE })).status).toBe(201);
    });

    test("a path id that is not a UUID is 400 naming id", async () => {
      const me = await signIn(target());
      for (const path of ["/v1/blobs/not-a-uuid", "/v1/blobs/not-a-uuid/download"]) {
        const body = await expectErrorEnvelope(await get(target(), me, path), "invalid_request");
        expect((body.error.errors ?? []).map((e) => e.field)).toEqual(["id"]);
      }
      await expectErrorEnvelope(await post(target(), me, "/v1/blobs/not-a-uuid/complete"), "invalid_request");
    });
  });

  describe("access", () => {
    test("every route needs a session", async () => {
      const id = Bun.randomUUIDv7();
      await expectErrorEnvelope(await call(target(), "POST", "/v1/blobs", { origin: WEB_ORIGIN, body: {} }), "unauthenticated");
      await expectErrorEnvelope(await call(target(), "GET", `/v1/blobs/${id}`), "unauthenticated");
      await expectErrorEnvelope(await call(target(), "POST", `/v1/blobs/${id}/complete`, { origin: WEB_ORIGIN }), "unauthenticated");
      await expectErrorEnvelope(await call(target(), "GET", `/v1/blobs/${id}/download`), "unauthenticated");
    });

    test("a POST without the web origin is 403", async () => {
      const me = await signIn(target());
      const res = await call(target(), "POST", "/v1/blobs", {
        cookie: me.cookie,
        body: { filename: "a.txt", contentType: "text/plain", sizeBytes: 1, sha256: "a".repeat(64) },
      });
      await expectErrorEnvelope(res, "permission_denied");
    });

    test("a blob of another org is 404 on every route, exactly like an unknown id", async () => {
      const owner = await signIn(target());
      const created = await uploaded(target(), owner);
      const stranger = await signIn(target(), { role: "owner" });
      const unknown = Bun.randomUUIDv7();
      for (const id of [created.blob.id, unknown]) {
        await expectErrorEnvelope(await get(target(), stranger, `/v1/blobs/${id}`), "not_found");
        await expectErrorEnvelope(await get(target(), stranger, `/v1/blobs/${id}/download`), "not_found");
        await expectErrorEnvelope(await post(target(), stranger, `/v1/blobs/${id}/complete`), "not_found");
      }
      // A grant row written into the wrong org does not leak the blob either.
      await grant(stranger.orgId, created.blob.id, "viewer", "user", stranger.userId);
      await expectErrorEnvelope(await get(target(), stranger, `/v1/blobs/${created.blob.id}`), "not_found");
    });

    test("an org owner or admin without a grant is 403: there is no admin bypass", async () => {
      const owner = await signIn(target());
      const created = await uploaded(target(), owner);
      for (const role of ["owner", "admin", "member"]) {
        const peer = await signIn(target(), { orgId: owner.orgId, role });
        await expectErrorEnvelope(await get(target(), peer, `/v1/blobs/${created.blob.id}`), "permission_denied");
        await expectErrorEnvelope(await get(target(), peer, `/v1/blobs/${created.blob.id}/download`), "permission_denied");
        await expectErrorEnvelope(await post(target(), peer, `/v1/blobs/${created.blob.id}/complete`), "permission_denied");
      }
    });

    test("a viewer may read and download but not complete", async () => {
      const owner = await signIn(target());
      const created = await createBlob(target(), owner);
      const peer = await signIn(target(), { orgId: owner.orgId });
      await grant(owner.orgId, created.blob.id, "viewer", "user", peer.userId);
      expect((await get(target(), peer, `/v1/blobs/${created.blob.id}`)).status).toBe(200);
      await expectErrorEnvelope(await post(target(), peer, `/v1/blobs/${created.blob.id}/complete`), "permission_denied");
      expect((await upload(created, created.bytes)).status).toBe(200);
      expect((await post(target(), owner, `/v1/blobs/${created.blob.id}/complete`)).status).toBe(200);
      expect((await get(target(), peer, `/v1/blobs/${created.blob.id}/download`)).status).toBe(200);
    });

    test("a guest uploads and reads its own blob", async () => {
      const guest = await signIn(target(), { role: "guest" });
      const created = await uploaded(target(), guest);
      expect((await get(target(), guest, `/v1/blobs/${created.blob.id}`)).status).toBe(200);
      const res = await get(target(), guest, `/v1/blobs/${created.blob.id}/download`);
      expect(res.status).toBe(200);
      const file = await fetch(((await res.json()) as Downloaded).download.url);
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(created.bytes);
    });

    test("a guest reaches another person's blob only through a direct grant, never through a set", async () => {
      const orgId = await createOrg();
      const owner = await signIn(target(), { orgId });
      const member = await signIn(target(), { orgId });
      const guest = await signIn(target(), { orgId, role: "guest" });
      const created = await uploaded(target(), owner);
      const path = `/v1/blobs/${created.blob.id}`;

      await expectErrorEnvelope(await get(target(), guest, path), "permission_denied");

      // Both the member and the guest are in channel C, and the blob is granted to C's members.
      const channel = Bun.randomUUIDv7();
      for (const [type, id] of [["user", member.userId], ["guest", guest.userId]]) {
        await exec(
          "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id) VALUES ($1, $2, 'channel', $3, 'member', $4, $5)",
          Bun.randomUUIDv7(),
          orgId,
          channel,
          type,
          id,
        );
      }
      await grant(orgId, created.blob.id, "viewer", "channel", channel, "member");
      expect((await get(target(), member, path)).status).toBe(200);
      await expectErrorEnvelope(await get(target(), guest, path), "permission_denied");
      await expectErrorEnvelope(await get(target(), guest, `${path}/download`), "permission_denied");

      await grant(orgId, created.blob.id, "viewer", "guest", guest.userId);
      expect((await get(target(), guest, path)).status).toBe(200);
      expect((await get(target(), guest, `${path}/download`)).status).toBe(200);
      await expectErrorEnvelope(await post(target(), guest, `${path}/complete`), "permission_denied");
    });
  });
});
