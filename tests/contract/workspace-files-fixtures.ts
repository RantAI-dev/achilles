// Fixtures for the W4-2c slice C suite (workspace-files): Drive upload-init, attach, thumbnails
// and duplicate. Both targets: the server reads PostgreSQL directly, the way the blobs suite reads
// `blobs`; the demo reads the same answers out of its store through `contractWorkspace`.
//
// The contract server (scripts/contract.sh) sets no ACHILLES_WORKSPACE_ORG_QUOTA_BYTES, so the
// default from crates/achilles-core/src/workspace_config.rs applies: 53_687_091_200 bytes.
import { expect } from "bun:test";
import { SQL } from "bun";

import { freshIp, WEB_ORIGIN } from "./fixtures.ts";
import type { ContractTarget } from "./harness.ts";
import { api, json, orgWithRoles, type Person } from "./org-fixtures.ts";
import { type Asset, type Space, syncOrgTuples } from "./workspace-fixtures.ts";

export const UPLOADS_PATH = "/v1/workspace/uploads";
export const FILES_PATH = "/v1/workspace/files";
export const ASSETS_PATH = "/v1/workspace/assets";
export const SPACES_PATH = "/v1/workspace/spaces";
export const ORG_QUOTA_LIMIT = 53_687_091_200;
export const THUMBNAIL_MAX_BYTES = 262_144;

const COOKIE = "achilles_session";

export interface BlobResource {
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

export interface CreatedUpload {
  blob: BlobResource;
  upload: { method: string; url: string; headers: { name: string; value: string }[]; expiresAt: string };
}

export interface CurrentVersion {
  id: string;
  versionNumber: number;
  sizeBytes: number;
  contentType: string;
  filename: string;
  hasThumbnail: boolean;
}

export type FileAsset = Asset & { currentVersion?: CurrentVersion | null };

export interface OrgStorage {
  activeBlobBytes: number;
  trashedBlobBytes: number;
  reservedBytes: number;
}

export interface RefsRow {
  sizeBytes: number;
  liveRefCount: number;
  trashedRefCount: number;
}

export interface FileVersionRow {
  id: string;
  versionNumber: number;
  blobId: string;
  thumbnailBlobId: string | null;
  isPinned: boolean;
  createdBy: string | null;
}

// --- Direct PostgreSQL reads and writes (the ledger has no HTTP surface) ---

let db: SQL | undefined;

function sql(): SQL {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  db ??= new SQL(url);
  return db;
}

async function query(text: string, ...params: unknown[]): Promise<Record<string, unknown>[]> {
  return (await sql().unsafe(text, params)) as Record<string, unknown>[];
}

/** The demo store's behind-the-API hook, bound to the same store as the demo transport. */
async function demoHook() {
  const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
  return contractWorkspace;
}

function number(value: unknown): number {
  return Number(value);
}

/** The org's counters; zeros when the org has no storage row yet. */
export async function orgStorage(target: ContractTarget, orgId: string): Promise<OrgStorage> {
  if (target.name === "demo") return (await demoHook()).orgStorage(orgId);
  const [row] = await query(
    "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes FROM workspace_org_storage WHERE org_id = $1",
    orgId,
  );
  if (row === undefined) return { activeBlobBytes: 0, trashedBlobBytes: 0, reservedBytes: 0 };
  return {
    activeBlobBytes: number(row.active_blob_bytes),
    trashedBlobBytes: number(row.trashed_blob_bytes),
    reservedBytes: number(row.reserved_bytes),
  };
}

/** Puts the org's counters exactly where a quota scenario needs them. */
export async function setOrgStorage(target: ContractTarget, orgId: string, activeBlobBytes: number, trashedBlobBytes: number, reservedBytes: number): Promise<void> {
  if (target.name === "demo") return (await demoHook()).setOrgStorage(orgId, activeBlobBytes, trashedBlobBytes, reservedBytes);
  await query(
    "INSERT INTO workspace_org_storage (org_id, active_blob_bytes, trashed_blob_bytes, reserved_bytes) VALUES ($1, $2, $3, $4) " +
      "ON CONFLICT (org_id) DO UPDATE SET active_blob_bytes = EXCLUDED.active_blob_bytes, " +
      "trashed_blob_bytes = EXCLUDED.trashed_blob_bytes, reserved_bytes = EXCLUDED.reserved_bytes, updated_at = now()",
    orgId,
    activeBlobBytes,
    trashedBlobBytes,
    reservedBytes,
  );
}

/** The reserved size for one blob, or null when it has no reservation row. */
export async function reservationSize(target: ContractTarget, orgId: string, blobId: string): Promise<number | null> {
  if (target.name === "demo") return (await demoHook()).reservationSize(orgId, blobId);
  const [row] = await query(
    "SELECT size_bytes FROM workspace_upload_reservations WHERE org_id = $1 AND blob_id = $2",
    orgId,
    blobId,
  );
  return row === undefined ? null : number(row.size_bytes);
}

/** Plants an already-expired reservation, as a crashed upload would leave behind. */
export async function insertExpiredReservation(target: ContractTarget, orgId: string, blobId: string, sizeBytes: number): Promise<void> {
  if (target.name === "demo") return (await demoHook()).insertExpiredReservation(orgId, blobId, sizeBytes);
  await query(
    "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) VALUES ($1, $2, $3, now() - interval '1 minute')",
    orgId,
    blobId,
    sizeBytes,
  );
}

/** Reservations still held for ready thumbnail blobs (filename `thumbnail.*`) in the org. */
export async function thumbnailReservationCount(target: ContractTarget, orgId: string): Promise<number> {
  if (target.name === "demo") return (await demoHook()).thumbnailReservationCount(orgId);
  const [row] = await query(
    "SELECT count(*)::int AS n FROM workspace_upload_reservations r " +
      "JOIN blobs b ON b.org_id = r.org_id AND b.id = r.blob_id " +
      "WHERE r.org_id = $1 AND b.filename LIKE 'thumbnail.%'",
    orgId,
  );
  return number(row?.n);
}

/** Ready thumbnail blobs (`thumbnail.*` filenames) in the org. */
export async function thumbnailBlobCount(target: ContractTarget, orgId: string): Promise<number> {
  if (target.name === "demo") return (await demoHook()).thumbnailBlobCount(orgId);
  const [row] = await query(
    "SELECT count(*)::int AS n FROM blobs WHERE org_id = $1 AND filename LIKE 'thumbnail.%'",
    orgId,
  );
  return number(row?.n);
}

/** The refs row for one blob, or null when no live or trashed version references it. */
export async function refsRow(target: ContractTarget, orgId: string, blobId: string): Promise<RefsRow | null> {
  if (target.name === "demo") return (await demoHook()).refsRow(orgId, blobId);
  const [row] = await query(
    "SELECT size_bytes, live_ref_count, trashed_ref_count FROM workspace_blob_refs WHERE org_id = $1 AND blob_id = $2",
    orgId,
    blobId,
  );
  if (row === undefined) return null;
  return { sizeBytes: number(row.size_bytes), liveRefCount: number(row.live_ref_count), trashedRefCount: number(row.trashed_ref_count) };
}

/** Every file version of one asset, in insertion order. */
export async function fileVersionsOf(target: ContractTarget, orgId: string, assetId: string): Promise<FileVersionRow[]> {
  if (target.name === "demo") return (await demoHook()).fileVersionsOf(orgId, assetId);
  const rows = await query(
    "SELECT id::text AS id, version_number, blob_id::text AS blob_id, thumbnail_blob_id::text AS thumbnail_blob_id, " +
      "is_pinned, created_by::text AS created_by FROM workspace_file_versions WHERE org_id = $1 AND asset_id = $2 ORDER BY created_at, id",
    orgId,
    assetId,
  );
  return rows.map((row) => ({
    id: row.id as string,
    versionNumber: number(row.version_number),
    blobId: row.blob_id as string,
    thumbnailBlobId: (row.thumbnail_blob_id as string | null) ?? null,
    isPinned: row.is_pinned === true,
    createdBy: (row.created_by as string | null) ?? null,
  }));
}

/** The asset's current_file_version_id, or null for a non-file asset. */
export async function assetCurrentVersionId(target: ContractTarget, assetId: string): Promise<string | null> {
  if (target.name === "demo") return (await demoHook()).assetCurrentVersionId(assetId);
  const [row] = await query("SELECT current_file_version_id::text AS id FROM workspace_assets WHERE id = $1", assetId);
  return ((row?.id as string | null | undefined) ?? null) || null;
}

/** How many blob.reclaim jobs name this blob in this org. */
export async function reclaimJobCount(target: ContractTarget, orgId: string, blobId: string): Promise<number> {
  if (target.name === "demo") return (await demoHook()).reclaimJobCount(orgId, blobId);
  const [row] = await query(
    "SELECT count(*)::int AS n FROM scheduled_jobs WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    orgId,
    blobId,
  );
  return number(row?.n);
}

/** Gives a guest direct viewer and editor tuples on one Space, as a space membership grant would. */
export async function grantGuestSpaceAccess(target: ContractTarget, orgId: string, spaceId: string, guestUserId: string): Promise<void> {
  if (target.name === "demo") return (await demoHook()).grantGuestSpaceAccess(orgId, spaceId, guestUserId);
  for (const relation of ["viewer", "editor"]) {
    await query(
      "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) " +
        "VALUES ($1, $2, 'space', $3, $4, 'guest', $5, NULL)",
      crypto.randomUUID(),
      orgId,
      spaceId,
      relation,
      guestUserId,
    );
  }
}

/** Gives a guest one direct viewer or editor tuple on one Space. */
export async function grantGuestSpaceRelation(target: ContractTarget, orgId: string, spaceId: string, guestUserId: string, relation: "viewer" | "editor"): Promise<void> {
  if (target.name === "demo") return (await demoHook()).grantGuestSpaceRelation(orgId, spaceId, guestUserId, relation);
  await query(
    "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) " +
      "VALUES ($1, $2, 'space', $3, $4, 'guest', $5, NULL)",
    crypto.randomUUID(),
    orgId,
    spaceId,
    relation,
    guestUserId,
  );
}

/** The metadata of every workspace.file_version_created audit row in the org, oldest first. */
export async function fileVersionCreatedAudit(target: ContractTarget, orgId: string): Promise<{ blobId: string | null; versionNumber: string | null; sizeBytes: string | null }[]> {
  if (target.name === "demo") return (await demoHook()).fileVersionCreatedAudit(orgId);
  const rows = await query(
    "SELECT metadata->>'blobId' AS blob_id, metadata->>'versionNumber' AS version_number, metadata->>'sizeBytes' AS size_bytes " +
      "FROM audit_logs WHERE org_id = $1 AND action = 'workspace.file_version_created' ORDER BY created_at, id",
    orgId,
  );
  return rows.map((row) => ({
    blobId: (row.blob_id as string | null) ?? null,
    versionNumber: (row.version_number as string | null) ?? null,
    sizeBytes: (row.size_bytes as string | null) ?? null,
  }));
}

// --- People, Spaces and assets through the existing workspace routes ---

/** A fresh org with owner, admin, member and guest signed in, and its org tuples backfilled. */
export async function freshOrg(target: ContractTarget) {
  const org = await orgWithRoles(target);
  await syncOrgTuples(target, org.orgId);
  return org;
}

export async function createSpaceAs(target: ContractTarget, caller: Person, body: Record<string, unknown>): Promise<Space> {
  return json<Space>(await api(target, "POST", SPACES_PATH, { cookie: caller.cookie, body }), 201);
}

export async function createAssetAs(
  target: ContractTarget,
  caller: Person,
  body: { kind: string; title: string; spaceId?: string },
): Promise<Asset> {
  return json<Asset>(await api(target, "POST", ASSETS_PATH, { cookie: caller.cookie, body }), 201);
}

/** A company Space every member can edit. */
export function editSpace(target: ContractTarget, owner: Person): Promise<Space> {
  return createSpaceAs(target, owner, { name: "Editable", visibility: "company", defaultAccess: "edit" });
}

/** A company Space every member can only view. */
export function viewSpace(target: ContractTarget, owner: Person): Promise<Space> {
  return createSpaceAs(target, owner, { name: "Read only", visibility: "company", defaultAccess: "view" });
}

/** A private Space only its owner (the manager) can see; other members get 404. */
export function hiddenSpace(target: ContractTarget, owner: Person): Promise<Space> {
  return createSpaceAs(target, owner, { name: "Hidden", visibility: "private", managerIds: [owner.userId] });
}

// --- Bytes: hashes and the smallest headers the server's sniff and dimension checks accept ---

export function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function be16(value: number): Uint8Array {
  return new Uint8Array([(value >> 8) & 0xff, value & 0xff]);
}

function be32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function le16(value: number): Uint8Array {
  return new Uint8Array([value & 0xff, (value >> 8) & 0xff]);
}

function le32(value: number): Uint8Array {
  return new Uint8Array([value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff]);
}

function ascii(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** A JPEG header (SOI, APP0, then a start-of-frame) claiming `width` by `height`, as the Rust tests build it. */
export function jpegBytes(width: number, height: number): Uint8Array {
  return concat(
    new Uint8Array([0xff, 0xd8]),
    new Uint8Array([0xff, 0xe0, 0x00, 0x10]),
    ascii("JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"),
    new Uint8Array([0xff, 0xc0, 0x00, 0x11, 0x08]),
    be16(height),
    be16(width),
    new Uint8Array([0x03, 0x01, 0x22]),
  );
}

/** A lossy WebP header (RIFF/WEBP, VP8) claiming `width` by `height`. */
export function webpBytes(width: number, height: number): Uint8Array {
  return concat(
    ascii("RIFF"),
    le32(0),
    ascii("WEBP"),
    ascii("VP8 "),
    le32(14),
    new Uint8Array([0, 0, 0, 0x9d, 0x01, 0x2a]),
    le16(width),
    le16(height),
  );
}

/** A PNG signature and IHDR claiming `width` by `height`. */
export function pngBytes(width: number, height: number): Uint8Array {
  return concat(
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    be32(13),
    ascii("IHDR"),
    be32(width),
    be32(height),
  );
}

/** The same header followed by zero padding up to `length` bytes. */
export function padTo(bytes: Uint8Array, length: number): Uint8Array {
  const out = new Uint8Array(length);
  out.set(bytes);
  return out;
}

// --- Uploads, attach and thumbnails over HTTP ---

export interface NewUpload {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
  spaceId?: string;
  assetId?: string;
}

function uploadFields(opts: NewUpload): Record<string, unknown> {
  const body: Record<string, unknown> = {
    filename: opts.filename,
    contentType: opts.contentType,
    sizeBytes: opts.bytes.length,
    sha256: sha256Hex(opts.bytes),
  };
  if (opts.spaceId !== undefined) body.spaceId = opts.spaceId;
  if (opts.assetId !== undefined) body.assetId = opts.assetId;
  return body;
}

/** POST /v1/workspace/uploads as is, so a test can assert on a refusal. */
export function initUpload(target: ContractTarget, caller: Person, opts: NewUpload): Promise<Response> {
  return api(target, "POST", UPLOADS_PATH, { cookie: caller.cookie, body: uploadFields(opts) });
}

/** POST /v1/blobs as is: the plain path, which reserves nothing. */
export function initPlainBlob(target: ContractTarget, caller: Person, opts: NewUpload): Promise<Response> {
  return api(target, "POST", "/v1/blobs", { cookie: caller.cookie, body: uploadFields(opts) });
}

/** Asserts the 201 answer of an upload-init: the same shape as POST /v1/blobs (plan item 15). */
export async function expectCreatedUpload(target: ContractTarget, res: Response, orgId: string): Promise<CreatedUpload> {
  const body = await json<CreatedUpload>(res, 201);
  expect(Object.keys(body).sort()).toEqual(["blob", "upload"]);
  expect(Object.keys(body.blob).sort()).toEqual(
    ["contentType", "createdAt", "expiresAt", "filename", "id", "sha256", "sizeBytes", "status", "uploadedAt"].sort(),
  );
  expect(body.blob.status).toBe("pending");
  expect(body.blob.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(body.upload.method).toBe("PUT");
  // The server presigns `/uploads/<orgId>/<blobId>?`; the demo door mints its token URL on its own
  // host, so a both-doors suite (workspace-storage) branches on the target the harness names.
  if (target.name === "demo") {
    expect(body.upload.url).toContain(`/demo-uploads/${body.blob.id}?`);
  } else {
    expect(body.upload.url).toContain(`/uploads/${orgId}/${body.blob.id}?`);
  }
  return body;
}

/**
 * PUTs the bytes to the presigned staging URL with exactly the headers the server returned.
 * With a target, the PUT goes through its external fetch (the demo transport on the demo door,
 * whose upload URL no real socket can open); without one, plain fetch, as the server suites ran.
 */
export async function putBytes(created: CreatedUpload, bytes: Uint8Array, target?: ContractTarget): Promise<void> {
  const headers: Record<string, string> = {};
  for (const header of created.upload.headers) headers[header.name] = header.value;
  const init: RequestInit = { method: "PUT", headers, body: bytes };
  const res = target === undefined ? await fetch(created.upload.url, init) : await target.external(created.upload.url, init);
  expect(res.status).toBe(200);
}

/** Completes one blob and asserts it went ready. */
export async function completeBlob(target: ContractTarget, caller: Person, blobId: string): Promise<void> {
  await json(await api(target, "POST", `/v1/blobs/${blobId}/complete`, { cookie: caller.cookie }), 200);
}

export interface ReadyBlob {
  blobId: string;
  bytes: Uint8Array;
}

/** A ready blob reserved through the workspace upload-init route. */
export async function readyWorkspaceBlob(target: ContractTarget, caller: Person, opts: NewUpload): Promise<ReadyBlob> {
  const created = await expectCreatedUpload(target, await initUpload(target, caller, opts), caller.orgId);
  await putBytes(created, opts.bytes, target);
  await completeBlob(target, caller, created.blob.id);
  return { blobId: created.blob.id, bytes: opts.bytes };
}

/** A ready blob from the plain POST /v1/blobs path (no reservation). */
export async function readyPlainBlob(target: ContractTarget, caller: Person, opts: NewUpload): Promise<ReadyBlob> {
  const created = await expectCreatedUpload(target, await initPlainBlob(target, caller, opts), caller.orgId);
  await putBytes(created, opts.bytes, target);
  await completeBlob(target, caller, created.blob.id);
  return { blobId: created.blob.id, bytes: opts.bytes };
}

/** POST /v1/workspace/files as is, so a test can assert on a refusal. */
export function attachRaw(target: ContractTarget, caller: Person, body: { blobId: string; title?: string; spaceId?: string }): Promise<Response> {
  return api(target, "POST", FILES_PATH, { cookie: caller.cookie, body });
}

/** Asserts a 201 attach and returns the file asset it created. */
export async function expectAttached(res: Response): Promise<FileAsset> {
  const asset = await json<FileAsset>(res, 201);
  expect(asset.kind).toBe("file");
  return asset;
}

/** The currentVersion the attach answer must carry (plan item 16). */
export function currentVersionOf(asset: FileAsset): CurrentVersion {
  expect(asset.currentVersion, "the answer carries currentVersion").toBeDefined();
  expect(asset.currentVersion).not.toBeNull();
  return asset.currentVersion as CurrentVersion;
}

/** hasThumbnail wherever the answer puts it: on currentVersion, or on the asset itself. */
export function hasThumbnailOf(body: unknown): boolean | undefined {
  const asset = body as FileAsset & { hasThumbnail?: boolean };
  return asset.currentVersion?.hasThumbnail ?? asset.hasThumbnail;
}

/** PUTs a raw thumbnail body to the asset's thumbnail route. */
export function putThumbnail(target: ContractTarget, caller: Person, assetId: string, bytes: Uint8Array, contentType: string): Promise<Response> {
  return target.fetch(`${ASSETS_PATH}/${assetId}/thumbnail`, {
    method: "PUT",
    headers: {
      "x-forwarded-for": freshIp(),
      cookie: `${COOKIE}=${caller.cookie}`,
      origin: WEB_ORIGIN,
      "content-type": contentType,
    },
    body: bytes,
  });
}

/** Uploads a workspace blob and attaches it as the caller; returns the file asset. */
export async function attachedFile(
  target: ContractTarget,
  caller: Person,
  opts: NewUpload & { title?: string; spaceId?: string },
): Promise<FileAsset> {
  const ready = await readyWorkspaceBlob(target, caller, opts);
  const body: { blobId: string; title?: string; spaceId?: string } = { blobId: ready.blobId };
  if (opts.title !== undefined) body.title = opts.title;
  if (opts.spaceId !== undefined) body.spaceId = opts.spaceId;
  return expectAttached(await attachRaw(target, caller, body));
}

/** A ready picture from the plain upload route: nothing is reserved for it. */
export async function plainImage(target: ContractTarget, caller: Person): Promise<string> {
  const picture = { filename: "diagram.png", contentType: "image/png", bytes: pngBytes(640, 480) };
  return (await readyPlainBlob(target, caller, picture)).blobId;
}
