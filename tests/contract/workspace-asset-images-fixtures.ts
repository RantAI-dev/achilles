// Fixtures for the images-in-a-Doc suites (workspace-asset-images*.contract.test.ts). Written before
// the build; do not edit to make the suites pass. Image bytes are built here from their headers only.
import { expect } from "bun:test";

import { exec } from "./fixtures.ts";
import type { ContractTarget } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import {
  ASSETS_PATH,
  jpegBytes,
  pngBytes,
  readyPlainBlob,
  readyWorkspaceBlob,
  webpBytes,
} from "./workspace-files-fixtures.ts";
import { oldAsset, syncOrgTuples, type Asset, type AssetKind } from "./workspace-fixtures.ts";

export type GrantRole = "viewer" | "commenter" | "editor";

const ASSETS = "/v1/workspace/assets";

export async function createAsset(target: ContractTarget, who: Person, kind: AssetKind, title = "Launch plan"): Promise<Asset> {
  // A closed kind is no longer created through the API; these suites are about documents, so
  // they keep using one that already exists (workspace-fixtures.ts `oldAsset`).
  if (kind === "doc" || kind === "sheet" || kind === "slide") return oldAsset(target, who, kind, title);
  return json<Asset>(await api(target, "POST", ASSETS, { cookie: who.cookie, body: { kind, title } }), 201);
}

export async function grant(target: ContractTarget, owner: Person, assetId: string, who: Person, role: GrantRole): Promise<void> {
  const res = await api(target, "POST", `${ASSETS}/${assetId}/grants`, { cookie: owner.cookie, body: { email: who.email, role } });
  await json(res, 201);
}

export async function grantWithId(target: ContractTarget, owner: Person, assetId: string, who: Person, role: GrantRole): Promise<string> {
  const res = await api(target, "POST", `${ASSETS}/${assetId}/grants`, { cookie: owner.cookie, body: { email: who.email, role } });
  return (await json<{ id: string }>(res, 201)).id;
}

export async function deleteGrant(target: ContractTarget, owner: Person, assetId: string, grantId: string): Promise<void> {
  const res = await api(target, "DELETE", `${ASSETS}/${assetId}/grants/${grantId}`, { cookie: owner.cookie });
  expect(res.status).toBe(204);
}

export async function joinedAs(
  target: ContractTarget,
  owner: Person,
  assetId: string,
  role: GrantRole,
  orgRole: "member" | "guest" = "member",
): Promise<Person> {
  const who = await person(target, orgRole, owner.orgId);
  await grant(target, owner, assetId, who, role);
  return who;
}

export interface Image {
  blobId: string;
  width: number;
  height: number;
  contentType: string;
  sizeBytes: number;
}

export interface Picture {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

/** A GIF89a signature and logical screen descriptor claiming `width` by `height`. */
export function gifBytes(width: number, height: number): Uint8Array {
  const out = new Uint8Array(13);
  out.set(new TextEncoder().encode("GIF89a"));
  const view = new DataView(out.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  return out;
}

/** A JPEG whose start-of-frame sits past 64 KiB, behind one full-size Exif segment, as a phone writes. */
export function lateFrameJpeg(width: number, height: number): Uint8Array {
  const plain = jpegBytes(width, height);
  const exif = new Uint8Array(2 + 0xffff);
  exif.set([0xff, 0xe1, 0xff, 0xff]);
  exif.set(new TextEncoder().encode("Exif\x00\x00"), 4);
  // SOI, APP0 (18 bytes), the Exif segment, then the frame header of the plain JPEG.
  return concat(plain.subarray(0, 20), exif, plain.subarray(20));
}

export function png(width = 640, height = 480): Picture {
  return { filename: "diagram.png", contentType: "image/png", bytes: pngBytes(width, height) };
}

export const FOUR_TYPES: (Picture & { width: number; height: number })[] = [
  { ...png(640, 480), width: 640, height: 480 },
  { filename: "site.jpg", contentType: "image/jpeg", bytes: jpegBytes(800, 600), width: 800, height: 600 },
  { filename: "chart.webp", contentType: "image/webp", bytes: webpBytes(320, 240), width: 320, height: 240 },
  { filename: "loader.gif", contentType: "image/gif", bytes: gifBytes(120, 90), width: 120, height: 90 },
];

/** A ready blob from the plain upload route: nothing is reserved for it. */
export async function plainImage(target: ContractTarget, who: Person, picture: Picture = png()): Promise<string> {
  return (await readyPlainBlob(target, who, picture)).blobId;
}

/** A ready blob uploaded for one Doc or Slide, so it carries a reservation. */
export async function docImage(target: ContractTarget, who: Person, assetId: string, picture: Picture = png()): Promise<string> {
  return (await readyWorkspaceBlob(target, who, { ...picture, assetId })).blobId;
}

export function imagesPath(assetId: string): string {
  return `${ASSETS_PATH}/${assetId}/images`;
}

export function register(
  target: ContractTarget,
  who: Person | undefined,
  assetId: string,
  blobId: string,
  sourceAssetId?: string,
): Promise<Response> {
  const body = sourceAssetId === undefined ? { blobId } : { blobId, sourceAssetId };
  return api(target, "POST", imagesPath(assetId), { cookie: who?.cookie, body });
}

/** Registers and asserts the 201 (or `status`) answer and its five fields. */
export async function registered(
  target: ContractTarget,
  who: Person,
  assetId: string,
  blobId: string,
  sourceAssetId?: string,
  status = 201,
): Promise<Image> {
  const image = await json<Image>(await register(target, who, assetId, blobId, sourceAssetId), status);
  expect(Object.keys(image).sort()).toEqual(["blobId", "contentType", "height", "sizeBytes", "width"]);
  expect(image.blobId).toBe(blobId);
  return image;
}

export function downloadImage(target: ContractTarget, who: Person | undefined, assetId: string, blobId: string): Promise<Response> {
  return api(target, "GET", `${imagesPath(assetId)}/${blobId}/download`, { cookie: who?.cookie });
}

/** The 200 answer of an image download: no-store, inline, 300 s; returns the bytes behind the URL. */
export async function downloadedBytes(target: ContractTarget, who: Person, assetId: string, blobId: string): Promise<Uint8Array> {
  const before = Date.now();
  const res = await downloadImage(target, who, assetId, blobId);
  expect(res.headers.get("cache-control") ?? "").toContain("no-store");
  const body = await json<{ url: string; expiresAt: string; filename: string; contentType: string; sizeBytes: number }>(res, 200);
  expect(Object.keys(body).sort()).toEqual(["contentType", "expiresAt", "filename", "sizeBytes", "url"]);
  expect(Date.parse(body.expiresAt) - before).toBeGreaterThanOrEqual(295_000);
  expect(Date.parse(body.expiresAt) - Date.now()).toBeLessThanOrEqual(305_000);
  const params = new URL(body.url).searchParams;
  expect(params.get("X-Amz-Expires")).toBe("300");
  expect(params.get("response-content-disposition") ?? "").toStartWith("inline");
  const file = await target.external(body.url);
  expect(file.status).toBe(200);
  return new Uint8Array(await file.arrayBuffer());
}

/** Makes a stored blob claim `sizeBytes`, as a lowered limit or a multipart upload would leave it. */
export async function setBlobSize(target: ContractTarget, blobId: string, sizeBytes: number): Promise<void> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    // The demo hook gains this method with the demo door of the build.
    (contractWorkspace as unknown as { setBlobSize(id: string, bytes: number): void }).setBlobSize(blobId, sizeBytes);
    return;
  }
  await exec("UPDATE blobs SET size = $2 WHERE id = $1", blobId, sizeBytes);
}

export interface Team {
  owner: Person;
  editor: Person;
  commenter: Person;
  viewer: Person;
  assetId: string;
}

/** An owner's document of `kind` with one person of each grant role. */
export async function team(target: ContractTarget, kind: "doc" | "slide" = "doc"): Promise<Team> {
  const owner = await person(target, "owner");
  await syncOrgTuples(target, owner.orgId);
  const assetId = (await createAsset(target, owner, kind)).id;
  const [editor, commenter, viewer] = await Promise.all([
    joinedAs(target, owner, assetId, "editor"),
    joinedAs(target, owner, assetId, "commenter"),
    joinedAs(target, owner, assetId, "viewer"),
  ]);
  return { owner, editor, commenter, viewer, assetId };
}

/** An owner with one document, for the cases that need no other role. */
export async function ownerWithDoc(target: ContractTarget): Promise<{ owner: Person; assetId: string }> {
  const owner = await person(target, "owner");
  await syncOrgTuples(target, owner.orgId);
  return { owner, assetId: (await createAsset(target, owner, "doc")).id };
}
