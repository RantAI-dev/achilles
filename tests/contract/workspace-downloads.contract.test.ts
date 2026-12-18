// Contract for Drive file downloads: a presigned JSON answer for a viewer of a file asset
// (never a redirect, never the bytes), the signed disposition and type clamping, the
// thumbnail variant, and the same download opened through a share link by token or by id.
// Both targets; the audit and link-use reads go through the demo store on the demo door.
import { expect, setDefaultTimeout, test } from "bun:test";
import { SQL } from "bun";

import { describeContract, expectErrorEnvelope, type ContractTarget } from "./harness.ts";
import { signInOn, spawnServer } from "./calendar-rsvp-fixtures.ts";
import { api, deactivateInDb, json, person, type Person } from "./org-fixtures.ts";
import { setShareLinkExpiresAt, trashAsset } from "./workspace-fixtures.ts";
import {
  ASSETS_PATH,
  attachedFile,
  bytesOf,
  createAssetAs,
  editSpace,
  fileVersionsOf,
  freshOrg,
  jpegBytes,
  pngBytes,
  putThumbnail,
  viewSpace,
  webpBytes,
  type FileAsset,
} from "./workspace-files-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

const SHARE_LINK_DOWNLOAD = "/v1/workspace/share-links/download";

// --- Direct PostgreSQL reads (audit rows and link uses have no HTTP surface) ---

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

/** Every blob.download_issued audit row for one blob: its actor and shareLinkId, oldest first. */
async function downloadIssuedRows(
  target: ContractTarget,
  orgId: string,
  blobId: string,
): Promise<{ actorId: string | null; shareLinkId: string | null }[]> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    return contractWorkspace.downloadIssuedRows(orgId, blobId);
  }
  const rows = await query(
    "SELECT actor_id::text AS actor_id, metadata->>'shareLinkId' AS share_link_id FROM audit_logs " +
      "WHERE org_id = $1 AND action = 'blob.download_issued' AND object_id = $2 ORDER BY created_at, id",
    orgId,
    blobId,
  );
  return rows.map((row) => ({
    actorId: (row.actor_id as string | null) ?? null,
    shareLinkId: (row.share_link_id as string | null) ?? null,
  }));
}

/** The shareLinkId of every blob.download_issued audit row for one blob, oldest first. */
async function downloadIssuedShareLinkIds(target: ContractTarget, orgId: string, blobId: string): Promise<(string | null)[]> {
  return (await downloadIssuedRows(target, orgId, blobId)).map((row) => row.shareLinkId);
}

/** How many use rows a share link holds for one caller. */
async function shareLinkUseCount(target: ContractTarget, linkId: string, userId: string): Promise<number> {
  if (target.name === "demo") {
    const { contractWorkspace } = await import("../../apps/web/src/demo/transport.ts");
    return contractWorkspace.shareLinkUseCount(linkId, userId);
  }
  const [row] = await query(
    "SELECT count(*)::int AS n FROM workspace_share_link_uses WHERE link_id = $1 AND user_id = $2",
    linkId,
    userId,
  );
  return Number(row?.n);
}

// --- The download answer and its signed query ---

interface IssuedDownload {
  url: string;
  expiresAt: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
}

function signedParams(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

/**
 * Asserts the 200 presigned JSON answer: the five fields, `Cache-Control: no-store`, no
 * redirect, an expiry 300 s after the request, and the signed query's 300 s expiry.
 */
async function expectIssuedDownload(res: Response, beforeMs: number, afterMs: number): Promise<IssuedDownload> {
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control") ?? "").toContain("no-store");
  expect(res.headers.get("location")).toBeNull();
  const body = (await res.json()) as IssuedDownload;
  expect(Object.keys(body).sort()).toEqual(["contentType", "expiresAt", "filename", "sizeBytes", "url"]);
  expect(body.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const expiresMs = Date.parse(body.expiresAt);
  expect(expiresMs - beforeMs).toBeGreaterThanOrEqual(295_000);
  expect(expiresMs - afterMs).toBeLessThanOrEqual(305_000);
  expect(signedParams(body.url).get("X-Amz-Expires")).toBe("300");
  return body;
}

/** One issued download through the direct route, timed around the request for the expiry check. */
async function downloadAs(
  target: () => ContractTarget,
  caller: Person,
  assetId: string,
  query = "",
): Promise<{ body: IssuedDownload; text: string }> {
  const before = Date.now();
  const res = await api(target(), "GET", `${ASSETS_PATH}/${assetId}/download${query}`, { cookie: caller.cookie });
  const after = Date.now();
  const text = await res.clone().text();
  const body = await expectIssuedDownload(res, before, after);
  return { body, text };
}

/** Fetches a presigned URL through the target's external fetch and returns its bytes. */
async function fetchedBytes(target: ContractTarget, url: string): Promise<Uint8Array> {
  const file = await target.external(url);
  expect(file.status).toBe(200);
  return new Uint8Array(await file.arrayBuffer());
}

/** A minimal MP4 header the sniff recognises as video/mp4. */
function mp4Bytes(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0, 0, 0, 24], 0);
  bytes.set(new TextEncoder().encode("ftyp"), 4);
  bytes.set(new TextEncoder().encode("isom"), 8);
  return bytes;
}

/** A minimal MP3 header the sniff recognises as audio/mpeg. */
function mp3Bytes(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x49, 0x44, 0x33], 0);
  return bytes;
}

interface CreatedLink {
  id: string;
  token: string;
}

/** Creates one share link on an asset as `caller`, members-only unless `audience` says otherwise. */
async function makeLink(
  target: ContractTarget,
  caller: Person,
  assetId: string,
  audience?: "members" | "members_and_guests",
): Promise<CreatedLink> {
  const body: Record<string, unknown> = { role: "viewer" };
  if (audience !== undefined) body.audience = audience;
  return json<CreatedLink>(
    await api(target, "POST", `${ASSETS_PATH}/${assetId}/share-links`, { cookie: caller.cookie, body }),
    201,
  );
}

/** Downloads through the share-link route with a raw body, timed for the expiry check. */
async function linkDownload(
  target: ContractTarget,
  caller: Person | undefined,
  body: Record<string, unknown>,
): Promise<Response> {
  return api(target, "POST", SHARE_LINK_DOWNLOAD, { cookie: caller?.cookie, body });
}

describeContract("workspace-downloads", (target) => {
  test("the owner, an editor and a viewer each get the presigned JSON answer, and the URL serves the uploaded bytes", async () => {
    const org = await freshOrg(target());
    const space = await viewSpace(target(), org.owner);
    const bytes = bytesOf("the quarterly paper, downloadable by viewers");
    const asset = await attachedFile(target(), org.owner, {
      filename: "paper.txt",
      contentType: "text/plain",
      bytes,
      spaceId: space.id,
    });
    const editor = await person(target(), "member", org.orgId);
    await json(
      await api(target(), "POST", `${ASSETS_PATH}/${asset.id}/grants`, {
        cookie: org.owner.cookie,
        body: { email: editor.email, role: "editor" },
      }),
      201,
    );

    for (const caller of [org.owner, editor, org.member]) {
      const { body, text } = await downloadAs(target, caller, asset.id);
      expect(text).not.toContain("quarterly paper");
      expect(body.filename).toBe("paper.txt");
      expect(body.contentType).toBe("text/plain");
      expect(body.sizeBytes).toBe(bytes.length);
      expect((signedParams(body.url).get("response-content-disposition") ?? "").startsWith("attachment")).toBe(true);
      expect(signedParams(body.url).get("response-content-disposition")).toBe(
        "attachment; filename=\"paper.txt\"; filename*=UTF-8''paper.txt",
      );
      expect(signedParams(body.url).get("response-content-type")).toBe("application/octet-stream");
      expect(signedParams(body.url).get("response-cache-control")).toBe("private, no-store");
      expect(await fetchedBytes(target(), body.url)).toEqual(bytes);
    }
  });

  test("inline stays inline for a PNG, an MP4 and an MP3; the default is attachment", async () => {
    const org = await freshOrg(target());
    const cases = [
      { filename: "shot.png", contentType: "image/png", bytes: pngBytes(10, 10), signed: "image/png" },
      { filename: "clip.mp4", contentType: "video/mp4", bytes: mp4Bytes(), signed: "video/mp4" },
      { filename: "song.mp3", contentType: "audio/mpeg", bytes: mp3Bytes(), signed: "audio/mpeg" },
    ];
    for (const opts of cases) {
      const asset = await attachedFile(target(), org.owner, opts);
      const inline = await downloadAs(target, org.owner, asset.id, "?disposition=inline");
      expect((signedParams(inline.body.url).get("response-content-disposition") ?? "").startsWith("inline")).toBe(true);
      expect(signedParams(inline.body.url).get("response-content-type")).toBe(opts.signed);
      expect(inline.body.contentType).toBe(opts.contentType);
      expect(await fetchedBytes(target(), inline.body.url)).toEqual(opts.bytes);

      const plain = await downloadAs(target, org.owner, asset.id);
      expect((signedParams(plain.body.url).get("response-content-disposition") ?? "").startsWith("attachment")).toBe(true);
      expect(signedParams(plain.body.url).get("response-content-type")).toBe(opts.signed);
    }
  });

  test("PNG bytes declared as octet-stream are signed as image/png inline", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "declared.bin",
      contentType: "application/octet-stream",
      bytes: pngBytes(10, 10),
    });

    const { body } = await downloadAs(target, org.owner, asset.id, "?disposition=inline");
    expect(signedParams(body.url).get("response-content-type")).toBe("image/png");
    expect((signedParams(body.url).get("response-content-disposition") ?? "").startsWith("inline")).toBe(true);
  });

  test("HTML bytes declared as image/png are signed as octet-stream attachment", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "fake.png",
      contentType: "image/png",
      bytes: bytesOf("<!doctype html><html><body>not a png</body></html>"),
    });

    const { body } = await downloadAs(target, org.owner, asset.id, "?disposition=inline");
    expect(signedParams(body.url).get("response-content-type")).toBe("application/octet-stream");
    expect((signedParams(body.url).get("response-content-disposition") ?? "").startsWith("attachment")).toBe(true);
  });

  test("a PDF asked for inline is attachment, with the PDF type signed", async () => {
    const org = await freshOrg(target());
    const bytes = bytesOf("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
    const asset = await attachedFile(target(), org.owner, {
      filename: "slides.pdf",
      contentType: "application/pdf",
      bytes,
    });

    const { body } = await downloadAs(target, org.owner, asset.id, "?disposition=inline");
    expect((signedParams(body.url).get("response-content-disposition") ?? "").startsWith("attachment")).toBe(true);
    expect(signedParams(body.url).get("response-content-type")).toBe("application/pdf");
    expect(body.contentType).toBe("application/pdf");
    expect(await fetchedBytes(target(), body.url)).toEqual(bytes);
  });

  test("a text file is signed as application/octet-stream attachment even when inline is asked", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "notes.txt",
      contentType: "text/plain",
      bytes: bytesOf("just some notes"),
    });

    const { body } = await downloadAs(target, org.owner, asset.id, "?disposition=inline");
    expect((signedParams(body.url).get("response-content-disposition") ?? "").startsWith("attachment")).toBe(true);
    expect(signedParams(body.url).get("response-content-type")).toBe("application/octet-stream");
    expect(body.contentType).toBe("text/plain");
  });

  test("HTML and SVG files asked for inline are attachment, signed as application/octet-stream", async () => {
    const org = await freshOrg(target());
    for (const opts of [
      { filename: "page.html", contentType: "text/html", bytes: bytesOf("<!doctype html><html><body>hi</body></html>") },
      {
        filename: "drawing.svg",
        contentType: "image/svg+xml",
        bytes: bytesOf('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      },
    ]) {
      const asset = await attachedFile(target(), org.owner, opts);
      const { body } = await downloadAs(target, org.owner, asset.id, "?disposition=inline");
      expect((signedParams(body.url).get("response-content-disposition") ?? "").startsWith("attachment")).toBe(true);
      expect(signedParams(body.url).get("response-content-type")).toBe("application/octet-stream");
      expect(await fetchedBytes(target(), body.url)).toEqual(opts.bytes);
    }
  });

  test("the thumbnail variant serves the thumbnail's bytes, and is 404 not_found without one", async () => {
    const org = await freshOrg(target());
    const asset: FileAsset = await attachedFile(target(), org.owner, {
      filename: "photo.jpg",
      contentType: "image/jpeg",
      bytes: jpegBytes(800, 600),
    });

    await expectErrorEnvelope(
      await api(target(), "GET", `${ASSETS_PATH}/${asset.id}/download?variant=thumbnail`, { cookie: org.owner.cookie }),
      "not_found",
    );

    const thumb = webpBytes(200, 150);
    await json(await putThumbnail(target(), org.owner, asset.id, thumb, "image/webp"), 200);
    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    expect(version?.thumbnailBlobId).not.toBeNull();

    const { body } = await downloadAs(target, org.owner, asset.id, "?variant=thumbnail");
    expect(body.filename).toBe("thumbnail.webp");
    expect(body.contentType).toBe("image/webp");
    expect(body.sizeBytes).toBe(thumb.length);
    expect(signedParams(body.url).get("response-content-type")).toBe("image/webp");
    expect(await fetchedBytes(target(), body.url)).toEqual(thumb);
  });

  test("an unknown variant or disposition is 400 invalid_request", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "notes.txt",
      contentType: "text/plain",
      bytes: bytesOf("notes"),
    });

    for (const query of ["?variant=poster", "?disposition=show", "?variant=", "?disposition="]) {
      await expectErrorEnvelope(
        await api(target(), "GET", `${ASSETS_PATH}/${asset.id}/download${query}`, { cookie: org.owner.cookie }),
        "invalid_request",
      );
    }
  });

  test("no access, another org's asset and an unknown id are all 404 not_found", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "private.txt",
      contentType: "text/plain",
      bytes: bytesOf("mine only"),
    });
    const outsider = await person(target(), "owner");

    await expectErrorEnvelope(
      await api(target(), "GET", `${ASSETS_PATH}/${asset.id}/download`, { cookie: org.member.cookie }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "GET", `${ASSETS_PATH}/${asset.id}/download`, { cookie: outsider.cookie }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "GET", `${ASSETS_PATH}/${Bun.randomUUIDv7()}/download`, { cookie: org.owner.cookie }),
      "not_found",
    );
  });

  test("a guest asking for a file in an open Space they have no access to is 404 not_found", async () => {
    const org = await freshOrg(target());
    const space = await viewSpace(target(), org.owner);
    const asset = await attachedFile(target(), org.owner, {
      filename: "open.txt",
      contentType: "text/plain",
      bytes: bytesOf("in an open space"),
      spaceId: space.id,
    });

    await expectErrorEnvelope(
      await api(target(), "GET", `${ASSETS_PATH}/${asset.id}/download`, { cookie: org.guest.cookie }),
      "not_found",
    );
  });

  test("a thumbnail variant for a person who cannot view the file is 404 not_found", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "photo.jpg",
      contentType: "image/jpeg",
      bytes: jpegBytes(800, 600),
    });
    await json(await putThumbnail(target(), org.owner, asset.id, webpBytes(100, 80), "image/webp"), 200);

    await expectErrorEnvelope(
      await api(target(), "GET", `${ASSETS_PATH}/${asset.id}/download?variant=thumbnail`, { cookie: org.member.cookie }),
      "not_found",
    );
  });

  test("a thumbnail variant on a trashed file with a thumbnail is 409 asset_trashed directly and 404 not_found through a link", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "photo.jpg",
      contentType: "image/jpeg",
      bytes: jpegBytes(800, 600),
    });
    await json(await putThumbnail(target(), org.owner, asset.id, webpBytes(100, 80), "image/webp"), 200);
    const link = await makeLink(target(), org.owner, asset.id);
    await trashAsset(target(), asset.id);

    await expectErrorEnvelope(
      await api(target(), "GET", `${ASSETS_PATH}/${asset.id}/download?variant=thumbnail`, { cookie: org.owner.cookie }),
      "asset_trashed",
    );
    await expectErrorEnvelope(
      await linkDownload(target(), org.member, { token: link.token, variant: "thumbnail" }),
      "not_found",
    );
  });

  test("a doc is 409 conflict and a trashed file is 409 asset_trashed", async () => {
    const org = await freshOrg(target());
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan" });
    await expectErrorEnvelope(
      await api(target(), "GET", `${ASSETS_PATH}/${doc.id}/download`, { cookie: org.owner.cookie }),
      "conflict",
    );

    const asset = await attachedFile(target(), org.owner, {
      filename: "old.txt",
      contentType: "text/plain",
      bytes: bytesOf("throw away"),
    });
    await trashAsset(target(), asset.id);
    await expectErrorEnvelope(
      await api(target(), "GET", `${ASSETS_PATH}/${asset.id}/download`, { cookie: org.owner.cookie }),
      "asset_trashed",
    );
  });

  test("no session is 401 on both download routes", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "notes.txt",
      contentType: "text/plain",
      bytes: bytesOf("notes"),
    });
    const link = await makeLink(target(), org.owner, asset.id);

    await expectErrorEnvelope(await api(target(), "GET", `${ASSETS_PATH}/${asset.id}/download`), "unauthenticated");
    await expectErrorEnvelope(await linkDownload(target(), undefined, { token: link.token }), "unauthenticated");
  });

  test("a file in an edit Space downloads for its editor member", async () => {
    const org = await freshOrg(target());
    const space = await editSpace(target(), org.owner);
    const bytes = bytesOf("shared editable file");
    const asset = await attachedFile(target(), org.owner, {
      filename: "shared.txt",
      contentType: "text/plain",
      bytes,
      spaceId: space.id,
    });

    const { body } = await downloadAs(target, org.member, asset.id);
    expect(body.filename).toBe("shared.txt");
    expect(await fetchedBytes(target(), body.url)).toEqual(bytes);
  });

  test("a share link token downloads for a member with no access of their own, records the use and the audit shareLinkId, and the link id then works for them only", async () => {
    const org = await freshOrg(target());
    const bytes = bytesOf("shared by link only");
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes,
    });
    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    const blobId = version?.blobId as string;
    const link = await makeLink(target(), org.owner, asset.id);

    // The owner's direct download carries no shareLinkId and records no use.
    await downloadAs(target, org.owner, asset.id);
    expect(await shareLinkUseCount(target(), link.id, org.member.userId)).toBe(0);
    expect(await downloadIssuedShareLinkIds(target(), org.orgId, blobId)).toEqual([null]);

    const before = Date.now();
    const res = await linkDownload(target(), org.member, { token: link.token });
    const after = Date.now();
    const text = await res.clone().text();
    const body = await expectIssuedDownload(res, before, after);
    expect(text).not.toContain(link.token);
    expect(body.url).not.toContain(link.token);
    expect(body.filename).toBe("linked.txt");
    expect(body.contentType).toBe("text/plain");
    expect(body.sizeBytes).toBe(bytes.length);
    expect(await fetchedBytes(target(), body.url)).toEqual(bytes);

    expect(await shareLinkUseCount(target(), link.id, org.member.userId)).toBe(1);
    const issued = await downloadIssuedShareLinkIds(target(), org.orgId, blobId);
    expect(issued).toContain(link.id);
    expect(issued).toContain(null);

    // The same member may now download by link id; a member who never opened the link may not.
    const byIdBefore = Date.now();
    const byId = await linkDownload(target(), org.member, { linkId: link.id });
    const byIdAfter = Date.now();
    await expectIssuedDownload(byId, byIdBefore, byIdAfter);
    const stranger = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(await linkDownload(target(), stranger, { linkId: link.id }), "not_found");
  });

  test("both token and linkId, or neither, is 400 invalid_request", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("linked"),
    });
    const link = await makeLink(target(), org.owner, asset.id);

    await expectErrorEnvelope(
      await linkDownload(target(), org.member, { token: link.token, linkId: link.id }),
      "invalid_request",
    );
    await expectErrorEnvelope(await linkDownload(target(), org.member, {}), "invalid_request");
  });

  test("a revoked link is 404 share_link_revoked and an expired link is 404 share_link_expired", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("linked"),
    });

    const revoked = await makeLink(target(), org.owner, asset.id);
    expect(
      (await api(target(), "DELETE", `${ASSETS_PATH}/${asset.id}/share-links/${revoked.id}`, { cookie: org.owner.cookie })).status,
    ).toBe(204);
    await expectErrorEnvelope(await linkDownload(target(), org.member, { token: revoked.token }), "share_link_revoked");

    const expired = await makeLink(target(), org.owner, asset.id);
    await setShareLinkExpiresAt(target(), expired.id, -3600);
    await expectErrorEnvelope(await linkDownload(target(), org.member, { token: expired.token }), "share_link_expired");
  });

  test("an unknown token, another org's member, a guest on a members link and a trashed asset are all 404 not_found through a link", async () => {
    const org = await freshOrg(target());
    const outsider = await person(target(), "member");
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("linked"),
    });
    const link = await makeLink(target(), org.owner, asset.id);

    await expectErrorEnvelope(await linkDownload(target(), org.member, { token: "A".repeat(43) }), "not_found");
    await expectErrorEnvelope(await linkDownload(target(), outsider, { token: link.token }), "not_found");
    await expectErrorEnvelope(await linkDownload(target(), org.guest, { token: link.token }), "not_found");

    const trashed = await attachedFile(target(), org.owner, {
      filename: "gone.txt",
      contentType: "text/plain",
      bytes: bytesOf("gone soon"),
    });
    const trashedLink = await makeLink(target(), org.owner, trashed.id);
    await trashAsset(target(), trashed.id);
    await expectErrorEnvelope(await linkDownload(target(), org.member, { token: trashedLink.token }), "not_found");
  });

  test("a share link on a doc is 409 conflict and records no link use", async () => {
    const org = await freshOrg(target());
    const doc = await createAssetAs(target(), org.owner, { kind: "doc", title: "Plan" });
    const link = await makeLink(target(), org.owner, doc.id);

    await expectErrorEnvelope(await linkDownload(target(), org.member, { token: link.token }), "conflict");
    expect(await shareLinkUseCount(target(), link.id, org.member.userId)).toBe(0);
  });

  test("a thumbnail variant through a link on a file without one is 404 and records no use or issued download", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("linked, no thumbnail"),
    });
    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    const link = await makeLink(target(), org.owner, asset.id);

    await expectErrorEnvelope(
      await linkDownload(target(), org.member, { token: link.token, variant: "thumbnail" }),
      "not_found",
    );
    expect(await shareLinkUseCount(target(), link.id, org.member.userId)).toBe(0);
    expect(await downloadIssuedShareLinkIds(target(), org.orgId, version?.blobId as string)).toEqual([]);
  });

  test("after a link is revoked, downloading by link id is 404 share_link_revoked and issues no new download", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("linked then revoked"),
    });
    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    const blobId = version?.blobId as string;
    const link = await makeLink(target(), org.owner, asset.id);

    const opened = await linkDownload(target(), org.member, { token: link.token });
    expect(opened.status).toBe(200);
    await opened.text();
    expect(await shareLinkUseCount(target(), link.id, org.member.userId)).toBe(1);
    expect((await downloadIssuedShareLinkIds(target(), org.orgId, blobId)).filter((id) => id === link.id)).toHaveLength(1);

    expect(
      (await api(target(), "DELETE", `${ASSETS_PATH}/${asset.id}/share-links/${link.id}`, { cookie: org.owner.cookie })).status,
    ).toBe(204);

    await expectErrorEnvelope(await linkDownload(target(), org.member, { linkId: link.id }), "share_link_revoked");
    expect((await downloadIssuedShareLinkIds(target(), org.orgId, blobId)).filter((id) => id === link.id)).toHaveLength(1);
  });

  test("an empty token is 400 invalid_request on /token", async () => {
    const org = await freshOrg(target());
    await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("linked"),
    });

    const envelope = await expectErrorEnvelope(
      await linkDownload(target(), org.member, { token: "" }),
      "invalid_request",
    );
    expect((envelope.error.errors ?? []).map((error) => error.field)).toContain("/token");
  });

  test("a linkId download adds exactly one issued row carrying the shareLinkId", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("count the issued rows"),
    });
    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    const blobId = version?.blobId as string;
    const link = await makeLink(target(), org.owner, asset.id);

    const opened = await linkDownload(target(), org.member, { token: link.token });
    expect(opened.status).toBe(200);
    await opened.text();
    const beforeRows = await downloadIssuedRows(target(), org.orgId, blobId);
    expect(beforeRows.filter((row) => row.shareLinkId === link.id)).toHaveLength(1);
    expect(beforeRows).toHaveLength(1);

    const byId = await linkDownload(target(), org.member, { linkId: link.id });
    expect(byId.status).toBe(200);
    await byId.text();
    const afterRows = await downloadIssuedRows(target(), org.orgId, blobId);
    expect(afterRows.filter((row) => row.shareLinkId === link.id)).toHaveLength(2);
    expect(afterRows).toHaveLength(2);
  });

  test("a thumbnail variant with inline disposition through a link serves the thumbnail and audits the thumbnail blob", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "photo.jpg",
      contentType: "image/jpeg",
      bytes: jpegBytes(800, 600),
    });
    const thumb = webpBytes(200, 150);
    await json(await putThumbnail(target(), org.owner, asset.id, thumb, "image/webp"), 200);
    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    const link = await makeLink(target(), org.owner, asset.id);

    const before = Date.now();
    const res = await linkDownload(target(), org.member, { token: link.token, variant: "thumbnail", disposition: "inline" });
    const after = Date.now();
    const body = await expectIssuedDownload(res, before, after);
    expect(body.filename).toBe("thumbnail.webp");
    expect(body.sizeBytes).toBe(thumb.length);
    expect(signedParams(body.url).get("response-content-type")).toBe("image/webp");
    expect((signedParams(body.url).get("response-content-disposition") ?? "").startsWith("inline")).toBe(true);
    expect(await fetchedBytes(target(), body.url)).toEqual(thumb);

    expect(await downloadIssuedShareLinkIds(target(), org.orgId, version?.thumbnailBlobId as string)).toEqual([link.id]);
    expect(await downloadIssuedShareLinkIds(target(), org.orgId, version?.blobId as string)).toEqual([]);
  });

  test("the signed query of a link download carries the response headers and a 300 second expiry", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("linked"),
    });
    const link = await makeLink(target(), org.owner, asset.id);

    const before = Date.now();
    const res = await linkDownload(target(), org.member, { token: link.token });
    const after = Date.now();
    const body = await expectIssuedDownload(res, before, after);
    const params = signedParams(body.url);
    expect(params.get("response-content-type")).toBe("application/octet-stream");
    expect((params.get("response-content-disposition") ?? "").startsWith("attachment")).toBe(true);
    expect(params.get("response-cache-control")).toBe("private, no-store");
    expect(params.get("X-Amz-Expires")).toBe("300");
  });

  test("a link whose creator was deactivated is 404 share_link_revoked with no use or audit row", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("creator deactivated"),
    });
    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    const link = await makeLink(target(), org.owner, asset.id);

    await deactivateInDb(target(), org.orgId, org.owner.userId);

    await expectErrorEnvelope(await linkDownload(target(), org.member, { token: link.token }), "share_link_revoked");
    expect(await shareLinkUseCount(target(), link.id, org.member.userId)).toBe(0);
    expect(await downloadIssuedShareLinkIds(target(), org.orgId, version?.blobId as string)).toEqual([]);
  });

  test("after an earlier open, linkId is 404 share_link_expired once expired and 404 not_found once trashed, with no new audit rows", async () => {
    const org = await freshOrg(target());

    const expiredAsset = await attachedFile(target(), org.owner, {
      filename: "expiring.txt",
      contentType: "text/plain",
      bytes: bytesOf("expiring link"),
    });
    const [expiredVersion] = await fileVersionsOf(target(), org.orgId, expiredAsset.id);
    const expiredBlob = expiredVersion?.blobId as string;
    const expiredLink = await makeLink(target(), org.owner, expiredAsset.id);
    const openedExpired = await linkDownload(target(), org.member, { token: expiredLink.token });
    expect(openedExpired.status).toBe(200);
    await openedExpired.text();
    await setShareLinkExpiresAt(target(), expiredLink.id, -3600);
    await expectErrorEnvelope(
      await linkDownload(target(), org.member, { linkId: expiredLink.id }),
      "share_link_expired",
    );
    expect((await downloadIssuedShareLinkIds(target(), org.orgId, expiredBlob)).filter((id) => id === expiredLink.id)).toHaveLength(1);

    const trashedAsset = await attachedFile(target(), org.owner, {
      filename: "trashing.txt",
      contentType: "text/plain",
      bytes: bytesOf("trashing link"),
    });
    const [trashedVersion] = await fileVersionsOf(target(), org.orgId, trashedAsset.id);
    const trashedBlob = trashedVersion?.blobId as string;
    const trashedLink = await makeLink(target(), org.owner, trashedAsset.id);
    const openedTrashed = await linkDownload(target(), org.member, { token: trashedLink.token });
    expect(openedTrashed.status).toBe(200);
    await openedTrashed.text();
    await trashAsset(target(), trashedAsset.id);
    await expectErrorEnvelope(await linkDownload(target(), org.member, { linkId: trashedLink.id }), "not_found");
    expect((await downloadIssuedShareLinkIds(target(), org.orgId, trashedBlob)).filter((id) => id === trashedLink.id)).toHaveLength(1);
  });

  test("a guest downloads through a members-and-guests link with the audit row on the guest, and is refused on a members link", async () => {
    const org = await freshOrg(target());
    const bytes = bytesOf("for members and guests");
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes,
    });
    const [version] = await fileVersionsOf(target(), org.orgId, asset.id);
    const blobId = version?.blobId as string;

    const guestLink = await makeLink(target(), org.owner, asset.id, "members_and_guests");
    const before = Date.now();
    const res = await linkDownload(target(), org.guest, { token: guestLink.token });
    const after = Date.now();
    const body = await expectIssuedDownload(res, before, after);
    expect(await fetchedBytes(target(), body.url)).toEqual(bytes);
    const rows = await downloadIssuedRows(target(), org.orgId, blobId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actorId).toBe(org.guest.userId);
    expect(rows[0]?.shareLinkId).toBe(guestLink.id);

    const membersLink = await makeLink(target(), org.owner, asset.id);
    await expectErrorEnvelope(await linkDownload(target(), org.guest, { token: membersLink.token }), "not_found");
    expect(await shareLinkUseCount(target(), membersLink.id, org.guest.userId)).toBe(0);
  });

  test("without object storage both download routes answer 503 unavailable with Retry-After, after the session check", async () => {
    // Server only: it spawns a server with no object storage configured.
    if (target().name !== "server") return;
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("linked"),
    });
    const link = await makeLink(target(), org.owner, asset.id);
    const server = await spawnServer(target());
    try {
      const owner = await signInOn(server, org.owner);
      const member = await signInOn(server, org.member);

      await expectErrorEnvelope(await api(server.target, "GET", `${ASSETS_PATH}/${asset.id}/download`), "unauthenticated");
      await expectErrorEnvelope(
        await api(server.target, "POST", SHARE_LINK_DOWNLOAD, { body: { token: link.token } }),
        "unauthenticated",
      );

      const direct = await api(server.target, "GET", `${ASSETS_PATH}/${asset.id}/download`, { cookie: owner.cookie });
      await expectErrorEnvelope(direct, "unavailable");
      expect(direct.headers.get("retry-after")).not.toBeNull();

      const viaLink = await api(server.target, "POST", SHARE_LINK_DOWNLOAD, {
        cookie: member.cookie,
        body: { token: link.token },
      });
      await expectErrorEnvelope(viaLink, "unavailable");
      expect(viaLink.headers.get("retry-after")).not.toBeNull();
    } finally {
      await server.stop();
    }
  });

  test("an unknown variant or disposition through a link is 400 invalid_request", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "linked.txt",
      contentType: "text/plain",
      bytes: bytesOf("linked"),
    });
    const link = await makeLink(target(), org.owner, asset.id);

    await expectErrorEnvelope(
      await linkDownload(target(), org.member, { token: link.token, variant: "poster" }),
      "invalid_request",
    );
    await expectErrorEnvelope(
      await linkDownload(target(), org.member, { token: link.token, disposition: "show" }),
      "invalid_request",
    );
  });

  test("twenty opens of one link at once all answer 200", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "a.txt",
      contentType: "text/plain",
      bytes: bytesOf("a"),
    });
    const link = await makeLink(target(), org.owner, asset.id);

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        api(target(), "POST", "/v1/workspace/share-links/open", { cookie: org.member.cookie, body: { token: link.token } }),
      ),
    );
    for (const res of responses) {
      const text = await res.text();
      expect(res.status, text).toBe(200);
    }
  });

  test("twenty downloads of one link at once all answer 200", async () => {
    const org = await freshOrg(target());
    const asset = await attachedFile(target(), org.owner, {
      filename: "a.txt",
      contentType: "text/plain",
      bytes: bytesOf("a"),
    });
    const link = await makeLink(target(), org.owner, asset.id);

    const responses = await Promise.all(
      Array.from({ length: 20 }, () => linkDownload(target(), org.member, { token: link.token })),
    );
    for (const res of responses) {
      const text = await res.text();
      expect(res.status, text).toBe(200);
    }
  });

  test("twenty downloads of a Space file link at once all answer 200", async () => {
    const org = await freshOrg(target());
    const space = await editSpace(target(), org.owner);
    const asset = await attachedFile(target(), org.member, {
      filename: "a.txt",
      contentType: "text/plain",
      bytes: bytesOf("a"),
      spaceId: space.id,
    });
    const link = await makeLink(target(), org.owner, asset.id);

    const responses = await Promise.all(
      Array.from({ length: 20 }, () => linkDownload(target(), org.member, { token: link.token })),
    );
    for (const res of responses) {
      const text = await res.text();
      expect(res.status, text).toBe(200);
    }
  });
});
