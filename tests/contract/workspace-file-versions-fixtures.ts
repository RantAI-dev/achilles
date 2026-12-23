// Fixtures for the file version history suite, on top of the Drive file fixtures. Both targets.
import { freshIp, WEB_ORIGIN } from "./fixtures.ts";
import type { ContractTarget } from "./harness.ts";
import type { Person } from "./org-fixtures.ts";
import { ASSETS_PATH, attachedFile, jpegBytes, type FileAsset } from "./workspace-files-fixtures.ts";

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
