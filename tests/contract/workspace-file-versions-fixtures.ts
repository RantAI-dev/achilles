// Fixtures for the file version history suite, on top of the Drive file fixtures. Both targets.
import { expect } from "bun:test";

import { exec, freshIp, WEB_ORIGIN } from "./fixtures.ts";
import { expectCamelCaseKeys, type ContractTarget } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import {
  ASSETS_PATH,
  assetCurrentVersionId,
  attachedFile,
  bytesOf,
  completeBlob,
  expectCreatedUpload,
  fileVersionsOf,
  jpegBytes,
  orgStorage,
  putBytes,
  sha256Hex,
  type CreatedUpload,
  type FileAsset,
  type NewUpload,
} from "./workspace-files-fixtures.ts";

/**
 * PUTs a WebP or JPEG thumbnail. `versionId` is the query parameter exactly as given, so a test
 * can send a malformed one; `undefined` sends none, as a browser tab of the previous release does.
 */
export function putVersionThumbnail(
  target: ContractTarget,
  caller: Person,
  assetId: string,
  versionId: string | undefined,
  bytes: Uint8Array,
): Promise<Response> {
  const query = versionId === undefined ? "" : `?versionId=${encodeURIComponent(versionId)}`;
  return target.fetch(`${ASSETS_PATH}/${assetId}/thumbnail${query}`, {
    method: "PUT",
    headers: {
      "x-forwarded-for": freshIp(),
      cookie: `achilles_session=${caller.cookie}`,
      origin: WEB_ORIGIN,
      "content-type": "image/webp",
    },
    body: bytes,
  });
}

/** An image file at version 1 with no thumbnail, in My Drive or in a Space. */
export function imageFile(target: ContractTarget, caller: Person, spaceId?: string): Promise<FileAsset> {
  const opts = { filename: "site-plan.jpg", contentType: "image/jpeg", bytes: jpegBytes(800, 600) };
  return attachedFile(target, caller, spaceId === undefined ? opts : { ...opts, spaceId });
}

// --- New versions over HTTP ---

/** Every field of one version: behaviour 8 of the history, and the moment the age rule may act. */
export const VERSION_KEYS = [
  "contentType",
  "createdAt",
  "createdBy",
  "filename",
  "hasThumbnail",
  "id",
  "isCurrent",
  "isPinned",
  "keptUntil",
  "restoredFromVersion",
  "sizeBytes",
  "supersededAt",
  "versionNumber",
];

export const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export interface FileVersion {
  id: string;
  versionNumber: number;
  filename: string;
  contentType: string;
  sizeBytes: number;
  hasThumbnail: boolean;
  isPinned: boolean;
  isCurrent: boolean;
  restoredFromVersion: number | null;
  createdBy: { id: string; displayName: string } | null;
  createdAt: string;
  supersededAt: string | null;
  keptUntil: string | null;
}

export interface FileVersionResult {
  asset: FileAsset;
  version: FileVersion;
}

export function textFile(filename: string, text: string, contentType = "text/plain"): NewUpload {
  return { filename, contentType, bytes: bytesOf(text) };
}

export const versionsPath = (assetId: string) => `${ASSETS_PATH}/${assetId}/versions`;

/** The body of the upload start of a new version: no `spaceId` and no `assetId`. */
export function versionUploadBody(file: NewUpload): Record<string, unknown> {
  return { filename: file.filename, contentType: file.contentType, sizeBytes: file.bytes.length, sha256: sha256Hex(file.bytes) };
}

export function startVersionUpload(target: ContractTarget, caller: Person | undefined, assetId: string, body: unknown): Promise<Response> {
  return api(target, "POST", `${versionsPath(assetId)}/uploads`, { cookie: caller?.cookie, body });
}

export function postVersion(target: ContractTarget, caller: Person | undefined, assetId: string, body: unknown): Promise<Response> {
  return api(target, "POST", versionsPath(assetId), { cookie: caller?.cookie, body });
}

export async function startedVersionUpload(target: ContractTarget, caller: Person, assetId: string, file: NewUpload): Promise<CreatedUpload> {
  return expectCreatedUpload(target, await startVersionUpload(target, caller, assetId, versionUploadBody(file)), caller.orgId);
}

/** Starts, sends and completes the upload of a new version, and returns the ready blob's id. */
export async function readyVersionBlob(target: ContractTarget, caller: Person, assetId: string, file: NewUpload): Promise<string> {
  const created = await startedVersionUpload(target, caller, assetId, file);
  await putBytes(created, file.bytes, target);
  await completeBlob(target, caller, created.blob.id);
  return created.blob.id;
}

/** Asserts a `FileVersionResult` with `status`, every field of the version and nothing else. */
export async function expectVersionResult(res: Response, status: number): Promise<FileVersionResult> {
  const body = await json<FileVersionResult>(res, status);
  expectCamelCaseKeys(body);
  expect(Object.keys(body).sort()).toEqual(["asset", "version"]);
  expect(Object.keys(body.version).sort()).toEqual(VERSION_KEYS);
  expect(body.version.createdAt).toMatch(TIMESTAMP);
  return body;
}

/** The whole way of one new version: upload start, bytes, complete, and the 201 of the POST. */
export async function uploadVersion(
  target: ContractTarget,
  caller: Person,
  assetId: string,
  file: NewUpload,
): Promise<FileVersionResult & { blobId: string }> {
  const blobId = await readyVersionBlob(target, caller, assetId, file);
  return { ...(await expectVersionResult(await postVersion(target, caller, assetId, { blobId }), 201)), blobId };
}

// --- Reads ---

export async function getAsset(target: ContractTarget, caller: Person, assetId: string): Promise<FileAsset> {
  return json<FileAsset>(await api(target, "GET", `${ASSETS_PATH}/${assetId}`, { cookie: caller.cookie }), 200);
}

/** Everything a refused request must leave as it was: the version rows, the pointer and the ledger. */
export async function stateOf(target: ContractTarget, orgId: string, assetId: string) {
  return {
    versions: await fileVersionsOf(target, orgId, assetId),
    currentVersionId: await assetCurrentVersionId(target, assetId),
    storage: await orgStorage(target, orgId),
  };
}

export interface Downloaded {
  filename: string;
  contentType: string;
  sizeBytes: number;
  url: string;
  bytes: Uint8Array;
}

/** Fetches what a download answer points at. On the server the signed URL also names the file as the answer does. */
async function fetchDownload(target: ContractTarget, res: Response): Promise<Downloaded> {
  const issued = await json<Omit<Downloaded, "bytes">>(res, 200);
  const file = await target.external(issued.url);
  expect(file.status).toBe(200);
  if (target.name === "server") {
    // The served header is not it: SeaweedFS ignores this override, AWS S3 honours it.
    expect(new URL(issued.url).searchParams.get("response-content-disposition") ?? "").toContain(`filename="${issued.filename}"`);
  }
  return { ...issued, bytes: new Uint8Array(await file.arrayBuffer()) };
}

export async function downloadOf(target: ContractTarget, caller: Person, assetId: string, variant: "file" | "thumbnail" = "file"): Promise<Downloaded> {
  return fetchDownload(target, await api(target, "GET", `${ASSETS_PATH}/${assetId}/download?variant=${variant}`, { cookie: caller.cookie }));
}

/** A share link on the file that `reader` has opened once; returns its token. */
export async function openedLink(
  target: ContractTarget,
  owner: Person,
  reader: Person,
  assetId: string,
  audience: "members" | "members_and_guests" = "members",
): Promise<string> {
  const link = await json<{ token: string }>(
    await api(target, "POST", `${ASSETS_PATH}/${assetId}/share-links`, { cookie: owner.cookie, body: { role: "viewer", audience } }),
    201,
  );
  await json(await api(target, "POST", "/v1/workspace/share-links/open", { cookie: reader.cookie, body: { token: link.token } }), 200);
  return link.token;
}

export async function linkDownloadOf(target: ContractTarget, caller: Person, token: string): Promise<Downloaded> {
  return fetchDownload(target, await api(target, "POST", "/v1/workspace/share-links/download", { cookie: caller.cookie, body: { token } }));
}

/** A picture on an old document, as its removed route left the row. False on the demo, which keeps none. */
export async function registerDocumentImage(target: ContractTarget, orgId: string, assetId: string, blobId: string): Promise<boolean> {
  if (target.name === "demo") return false;
  await exec("INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height) VALUES ($1, $2, $3, 64, 48)", orgId, assetId, blobId);
  return true;
}
