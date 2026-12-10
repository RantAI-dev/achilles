// Contract for room photos and videos: an org admin attaches ready blobs (the W1-5 upload flow, no
// second upload path) to a meeting room, reorders and removes them; every member lists and downloads
// them; the type is read from the bytes, not the name; guests get the rooms guest rule (403 and one
// blocked audit row); another org gets 404. Limits: 10 items per room, an image at most 10485760
// bytes, a video at most 26214400 bytes (the default blob maximum).
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { type ContractTarget, describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, auditActions, auditRows, json, orgWithRoles, type Page, type Person } from "./org-fixtures.ts";

interface Room {
  id: string;
  name: string;
  archivedAt: string | null;
  coverMediaId: string | null;
  mediaCount: number;
}

interface RoomMedia {
  id: string;
  roomId: string;
  blobId: string;
  kind: "image" | "video";
  contentType: string;
  sizeBytes: number;
  position: number;
  isCover: boolean;
  hasThumbnail: boolean;
  createdAt: string;
  updatedAt: string;
}

interface Downloaded {
  blob: { id: string; contentType: string; sizeBytes: number };
  download: { method: string; url: string; expiresAt: string };
}

const MEDIA_KEYS = ["blobId", "contentType", "createdAt", "hasThumbnail", "id", "isCover", "kind", "position", "roomId", "sizeBytes", "updatedAt"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const BLOCKED = "calendar.room_booking_blocked";
const MAX_IMAGE_BYTES = 10_485_760;
const MAX_THUMBNAIL_BYTES = 262_144;

// Signatures only; the server reads the first bytes and nothing decodes the rest.
const SIGNATURES: Record<string, number[]> = {
  "image/jpeg": [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00],
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52],
  "image/webp": [0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20],
  "video/mp4": [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00],
  "video/webm": [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d],
  "application/pdf": [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a],
};

function bytesOf(kind: string, size = 2048): Uint8Array {
  const out = new Uint8Array(size);
  out.set(SIGNATURES[kind]);
  // A random tail, so two uploads never share a digest.
  crypto.getRandomValues(out.subarray(SIGNATURES[kind].length, Math.min(size, SIGNATURES[kind].length + 64)));
  return out;
}

function unique(prefix: string): string {
  return `${prefix} ${Bun.randomUUIDv7().slice(-8)}`;
}

setDefaultTimeout(60_000);

describeContract("calendar.settings", (target) => {
  const call = (caller: Person, method: string, path: string, body?: unknown) => api(target(), method, path, { cookie: caller.cookie, body });

  async function createRoom(caller: Person): Promise<Room> {
    return json<Room>(await call(caller, "POST", "/v1/calendar/rooms", { name: unique("Huddle"), capacity: 6 }), 201);
  }

  /** Uploads `bytes` through the blob flow as `who`, declared as `contentType`; returns the ready blob id. */
  async function upload(who: Person, bytes: Uint8Array, contentType: string, filename = "room.jpg"): Promise<string> {
    const t: ContractTarget = target();
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const created = await json<{ blob: { id: string }; upload: { url: string; headers: { name: string; value: string }[] } }>(
      await call(who, "POST", "/v1/blobs", { filename, contentType, sizeBytes: bytes.length, sha256 }),
      201,
    );
    const headers: Record<string, string> = {};
    for (const h of created.upload.headers) headers[h.name] = h.value;
    expect((await t.external(created.upload.url, { method: "PUT", headers, body: bytes })).status).toBe(200);
    await json(await call(who, "POST", `/v1/blobs/${created.blob.id}/complete`), 200);
    return created.blob.id;
  }

  async function attach(who: Person, roomId: string, blobId: string): Promise<Response> {
    return call(who, "POST", `/v1/calendar/rooms/${roomId}/media`, { blobId });
  }

  async function addMedia(who: Person, roomId: string, kind = "image/jpeg"): Promise<RoomMedia> {
    const blobId = await upload(who, bytesOf(kind), kind);
    return json<RoomMedia>(await attach(who, roomId, blobId), 201);
  }

  async function list(who: Person, roomId: string): Promise<RoomMedia[]> {
    const page = await json<Page<RoomMedia>>(await call(who, "GET", `/v1/calendar/rooms/${roomId}/media`), 200);
    expect(page.nextCursor).toBeNull();
    return page.data;
  }

  async function getRoom(who: Person, roomId: string): Promise<Room> {
    return json<Room>(await call(who, "GET", `/v1/calendar/rooms/${roomId}`), 200);
  }

  test("openapi.json documents every room media path", () => {
    expect(Object.keys(openapi.paths)).toEqual(
      expect.arrayContaining([
        "/v1/calendar/rooms/{roomId}/media",
        "/v1/calendar/rooms/{roomId}/media/reorder",
        "/v1/calendar/rooms/{roomId}/media/{mediaId}",
        "/v1/calendar/rooms/{roomId}/media/{mediaId}/download",
      ]),
    );
  });

  test("a new room has no cover and no media", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    expect(room.coverMediaId).toBeNull();
    expect(room.mediaCount).toBe(0);
    expect(await list(org.member, room.id)).toEqual([]);
  });

  test("an admin attaches a JPEG: 201, exact shape, first image is the cover, audited", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const bytes = bytesOf("image/jpeg");
    const blobId = await upload(org.admin, bytes, "image/jpeg", "boardroom-window.jpg");
    const media = await json<RoomMedia>(await attach(org.admin, room.id, blobId), 201);
    expect(Object.keys(media).sort()).toEqual(MEDIA_KEYS);
    expectCamelCaseKeys(media);
    expect(media).toMatchObject({ roomId: room.id, blobId, kind: "image", contentType: "image/jpeg", sizeBytes: bytes.length, position: 0, isCover: true, hasThumbnail: false });
    expect(media.createdAt).toMatch(ISO);
    expect(media.updatedAt).toMatch(ISO);

    const after = await getRoom(org.member, room.id);
    expect(after.coverMediaId).toBe(media.id);
    expect(after.mediaCount).toBe(1);
    expect(await auditActions(target(), org.orgId)).toContain("calendar.room_media_added");
  });

  test("PNG, WebP, MP4 and WebM are accepted; a video is never the cover; members list them in order", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const video = await addMedia(org.admin, room.id, "video/mp4");
    expect(video).toMatchObject({ kind: "video", position: 0, isCover: false });
    expect((await getRoom(org.member, room.id)).coverMediaId).toBeNull();

    const png = await addMedia(org.admin, room.id, "image/png");
    expect(png).toMatchObject({ kind: "image", position: 1, isCover: true });
    const webp = await addMedia(org.owner, room.id, "image/webp");
    expect(webp).toMatchObject({ kind: "image", position: 2, isCover: false });
    const webm = await addMedia(org.admin, room.id, "video/webm");
    expect(webm).toMatchObject({ kind: "video", contentType: "video/webm", position: 3, isCover: false });

    const listed = await list(org.member, room.id);
    expect(listed.map((m) => m.id)).toEqual([video.id, png.id, webp.id, webm.id]);
    expect(listed.map((m) => m.position)).toEqual([0, 1, 2, 3]);
    expect(listed.filter((m) => m.isCover).map((m) => m.id)).toEqual([png.id]);
    expectCamelCaseKeys(listed);
    const room2 = await getRoom(org.member, room.id);
    expect(room2.coverMediaId).toBe(png.id);
    expect(room2.mediaCount).toBe(4);
  });

  test("the list pages with limit and an opaque cursor", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const a = await addMedia(org.admin, room.id);
    const b = await addMedia(org.admin, room.id, "image/png");
    const first = await json<Page<RoomMedia>>(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}/media?limit=1`), 200);
    expect(first.data.map((m) => m.id)).toEqual([a.id]);
    expect(first.nextCursor).not.toBeNull();
    const second = await json<Page<RoomMedia>>(
      await call(org.member, "GET", `/v1/calendar/rooms/${room.id}/media?limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`),
      200,
    );
    expect(second.data.map((m) => m.id)).toEqual([b.id]);
    expect(second.nextCursor).toBeNull();
    await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}/media?limit=-1`), "invalid_request");
    await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}/media?limit=0`), "invalid_request");
  });

  test("reorder: the new order is returned and listed, the first image becomes the cover, audited", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const a = await addMedia(org.admin, room.id);
    const b = await addMedia(org.admin, room.id, "image/png");
    const v = await addMedia(org.admin, room.id, "video/webm");
    const page = await json<Page<RoomMedia>>(
      await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/media/reorder`, { mediaIds: [v.id, b.id, a.id] }),
      200,
    );
    expect(page.nextCursor).toBeNull();
    expect(page.data.map((m) => [m.id, m.position, m.isCover])).toEqual([
      [v.id, 0, false],
      [b.id, 1, true],
      [a.id, 2, false],
    ]);
    expect((await list(org.member, room.id)).map((m) => m.id)).toEqual([v.id, b.id, a.id]);
    expect((await getRoom(org.member, room.id)).coverMediaId).toBe(b.id);
    expect(await auditActions(target(), org.orgId)).toContain("calendar.room_media_reordered");
  });

  test("reorder with a missing, extra, duplicate or unknown id is 400 on /mediaIds and changes nothing", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const a = await addMedia(org.admin, room.id);
    const b = await addMedia(org.admin, room.id, "image/png");
    const otherRoom = await createRoom(org.admin);
    const elsewhere = await addMedia(org.admin, otherRoom.id);
    const bodies: unknown[] = [
      { mediaIds: [a.id] },
      { mediaIds: [a.id, b.id, Bun.randomUUIDv7()] },
      { mediaIds: [a.id, a.id] },
      { mediaIds: [b.id, elsewhere.id] },
      { mediaIds: [b.id, "not-a-uuid"] },
      { mediaIds: "nope" },
    ];
    for (const body of bodies) {
      const env = await expectErrorEnvelope(await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/media/reorder`, body), "invalid_request");
      expect(env.error.errors?.map((e) => e.field)).toContain("/mediaIds");
    }
    const extra = await expectErrorEnvelope(
      await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/media/reorder`, { mediaIds: [b.id, a.id], extra: true }),
      "invalid_request",
    );
    expect(extra.error.errors?.map((e) => e.field)).toEqual(["/extra"]);
    // docs/conventions.md: every bad field is reported, not only the first.
    const twoUnknown = await expectErrorEnvelope(
      await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/media/reorder`, { mediaIds: [b.id, a.id], extra: true, other: 1 }),
      "invalid_request",
    );
    expect(twoUnknown.error.errors?.map((e) => e.field).sort()).toEqual(["/extra", "/other"]);
    expect((await list(org.member, room.id)).map((m) => m.id)).toEqual([a.id, b.id]);
  });

  test("the type is read from the bytes: a PDF named .png, a PNG declared as JPEG and an unknown type are 415", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const pdfAsPng = await upload(org.admin, bytesOf("application/pdf"), "image/png", "floor-plan.png");
    await expectErrorEnvelope(await attach(org.admin, room.id, pdfAsPng), "unsupported_media_type");
    const pngAsJpeg = await upload(org.admin, bytesOf("image/png"), "image/jpeg", "whiteboard.jpg");
    await expectErrorEnvelope(await attach(org.admin, room.id, pngAsJpeg), "unsupported_media_type");
    const pdf = await upload(org.admin, bytesOf("application/pdf"), "application/pdf", "floor-plan.pdf");
    await expectErrorEnvelope(await attach(org.admin, room.id, pdf), "unsupported_media_type");
    expect(await list(org.member, room.id)).toEqual([]);
  });

  test("an image over 10485760 bytes is 413; exactly 10485760 is accepted", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const over = await upload(org.admin, bytesOf("image/png", MAX_IMAGE_BYTES + 1), "image/png", "panorama.png");
    await expectErrorEnvelope(await attach(org.admin, room.id, over), "payload_too_large");
    const exact = await upload(org.admin, bytesOf("image/png", MAX_IMAGE_BYTES), "image/png", "panorama.png");
    expect((await json<RoomMedia>(await attach(org.admin, room.id, exact), 201)).sizeBytes).toBe(MAX_IMAGE_BYTES);
  });

  test("the 11th item is 409 room_media_limit_reached; the same blob twice is 409 conflict", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const first = await addMedia(org.admin, room.id);
    await expectErrorEnvelope(await attach(org.admin, room.id, first.blobId), "conflict");
    for (let i = 1; i < 10; i++) await addMedia(org.admin, room.id, i % 2 === 0 ? "image/jpeg" : "image/webp");
    const eleventh = await upload(org.admin, bytesOf("image/png"), "image/png");
    await expectErrorEnvelope(await attach(org.admin, room.id, eleventh), "room_media_limit_reached");
    expect((await getRoom(org.member, room.id)).mediaCount).toBe(10);
  });

  test("a member cannot attach, reorder or delete: 403", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const media = await addMedia(org.admin, room.id);
    const own = await upload(org.member, bytesOf("image/jpeg"), "image/jpeg");
    await expectErrorEnvelope(await attach(org.member, room.id, own), "permission_denied");
    await expectErrorEnvelope(
      await call(org.member, "POST", `/v1/calendar/rooms/${room.id}/media/reorder`, { mediaIds: [media.id] }),
      "permission_denied",
    );
    await expectErrorEnvelope(await call(org.member, "DELETE", `/v1/calendar/rooms/${room.id}/media/${media.id}`), "permission_denied");
    expect((await list(org.member, room.id)).map((m) => m.id)).toEqual([media.id]);
  });

  test("an admin cannot attach a blob someone else uploaded: 404", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const membersBlob = await upload(org.member, bytesOf("image/jpeg"), "image/jpeg", "desk.jpg");
    await expectErrorEnvelope(await attach(org.admin, room.id, membersBlob), "not_found");
    await expectErrorEnvelope(await attach(org.admin, room.id, Bun.randomUUIDv7()), "not_found");
    expect(await list(org.member, room.id)).toEqual([]);
  });

  test("another org gets 404 on every media route, and cannot attach this org's blob to its own room", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const media = await addMedia(org.admin, room.id);
    const base = `/v1/calendar/rooms/${room.id}/media`;
    for (const who of [other.admin, other.member]) {
      await expectErrorEnvelope(await call(who, "GET", base), "not_found");
      await expectErrorEnvelope(await call(who, "GET", `${base}/${media.id}/download`), "not_found");
    }
    const foreignBlob = await upload(other.admin, bytesOf("image/jpeg"), "image/jpeg");
    await expectErrorEnvelope(await attach(other.admin, room.id, foreignBlob), "not_found");
    await expectErrorEnvelope(await call(other.admin, "POST", `${base}/reorder`, { mediaIds: [media.id] }), "not_found");
    await expectErrorEnvelope(await call(other.admin, "DELETE", `${base}/${media.id}`), "not_found");

    const theirRoom = await createRoom(other.admin);
    await expectErrorEnvelope(await attach(other.admin, theirRoom.id, media.blobId), "not_found");
    expect((await list(org.member, room.id)).map((m) => m.id)).toEqual([media.id]);
  });

  test("a guest gets 403 on every media route and each attempt writes one blocked audit row", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const media = await addMedia(org.admin, room.id);
    const base = `/v1/calendar/rooms/${room.id}/media`;
    const before = (await auditRows(target(), org.orgId)).length;
    const attempts: [string, string, unknown?][] = [
      ["GET", base],
      ["POST", base, { blobId: media.blobId }],
      ["POST", `${base}/reorder`, { mediaIds: [media.id] }],
      ["DELETE", `${base}/${media.id}`],
      ["GET", `${base}/${media.id}/download`],
      ["PUT", base, {}],
      ["GET", `${base}/${media.id}/x`],
      ["GET", `/v1/calendar/rooms/not-a-uuid/media`],
    ];
    for (const [method, path, body] of attempts) {
      await expectErrorEnvelope(await call(org.guest, method, path, body), "permission_denied");
    }
    const blocked = (await auditRows(target(), org.orgId)).slice(before).filter((row) => row.action === BLOCKED);
    // Each row names the room it was about, never the media item; the unparseable room id records none.
    expect(blocked.map((row) => row.objectId)).toEqual([...attempts.slice(0, -1).map(() => room.id), null]);
    expect(blocked.map((row) => row.objectType)).toEqual(attempts.map(() => "meeting_room"));
    await expectErrorEnvelope(await call(org.admin, "PUT", base, {}), "method_not_allowed");
    await expectErrorEnvelope(await call(org.admin, "GET", `${base}/${media.id}/x`), "not_found");
  });

  test("add, reorder and remove audit rows name the room as a meeting_room on both doors", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const before = (await auditRows(target(), org.orgId)).length;
    const a = await addMedia(org.admin, room.id);
    const b = await addMedia(org.admin, room.id, "image/png");
    await json(await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/media/reorder`, { mediaIds: [b.id, a.id] }), 200);
    expect((await call(org.admin, "DELETE", `/v1/calendar/rooms/${room.id}/media/${a.id}`)).status).toBe(204);
    const rows = (await auditRows(target(), org.orgId)).slice(before).filter((row) => row.action.startsWith("calendar.room_media_"));
    expect(rows.map((row) => [row.action, row.objectType, row.objectId])).toEqual([
      ["calendar.room_media_added", "meeting_room", room.id],
      ["calendar.room_media_added", "meeting_room", room.id],
      ["calendar.room_media_reordered", "meeting_room", room.id],
      ["calendar.room_media_removed", "meeting_room", room.id],
    ]);
  });

  test("delete: 204, positions close the gap, the cover moves, audited; a second delete is 404", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const a = await addMedia(org.admin, room.id);
    const b = await addMedia(org.admin, room.id, "video/mp4");
    const c = await addMedia(org.admin, room.id, "image/png");
    const res = await call(org.admin, "DELETE", `/v1/calendar/rooms/${room.id}/media/${a.id}`);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    const left = await list(org.member, room.id);
    expect(left.map((m) => [m.id, m.position, m.isCover])).toEqual([
      [b.id, 0, false],
      [c.id, 1, true],
    ]);
    const after = await getRoom(org.member, room.id);
    expect(after.coverMediaId).toBe(c.id);
    expect(after.mediaCount).toBe(2);
    expect(await auditActions(target(), org.orgId)).toContain("calendar.room_media_removed");
    await expectErrorEnvelope(await call(org.admin, "DELETE", `/v1/calendar/rooms/${room.id}/media/${a.id}`), "not_found");
  });

  test("a member downloads the exact bytes; no-store; a media id from another room is 404", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const bytes = bytesOf("image/webp", 4096);
    const blobId = await upload(org.admin, bytes, "image/webp", "lounge.webp");
    const media = await json<RoomMedia>(await attach(org.admin, room.id, blobId), 201);
    const res = await call(org.member, "GET", `/v1/calendar/rooms/${room.id}/media/${media.id}/download`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await json<Downloaded>(res, 200);
    expect(body.blob.id).toBe(blobId);
    const fetched = await target().external(body.download.url);
    expect(fetched.status).toBe(200);
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(bytes);

    const otherRoom = await createRoom(org.admin);
    await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/rooms/${otherRoom.id}/media/${media.id}/download`), "not_found");
    await expectErrorEnvelope(await call(org.admin, "DELETE", `/v1/calendar/rooms/${otherRoom.id}/media/${media.id}`), "not_found");
    await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}/media/${Bun.randomUUIDv7()}/download`), "not_found");
  });

  // Thumbnails: the browser uploads a small copy of a photo next to it, and the cover thumbnails
  // in room lists download that copy. A photo without one serves the full image.

  test("a photo with a thumbnail: hasThumbnail, the thumbnail variant downloads the small blob, the default the full one", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const fullBytes = bytesOf("image/jpeg", 300_000);
    const blobId = await upload(org.admin, fullBytes, "image/jpeg", "boardroom.jpg");
    const thumbBytes = bytesOf("image/webp", 4096);
    const thumbnailBlobId = await upload(org.admin, thumbBytes, "image/webp", "boardroom-thumb.webp");
    const media = await json<RoomMedia>(await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/media`, { blobId, thumbnailBlobId }), 201);
    expect(Object.keys(media).sort()).toEqual(MEDIA_KEYS);
    expect(media).toMatchObject({ blobId, kind: "image", sizeBytes: fullBytes.length, isCover: true, hasThumbnail: true });
    expect((await list(org.member, room.id))[0].hasThumbnail).toBe(true);

    const base = `/v1/calendar/rooms/${room.id}/media/${media.id}/download`;
    const full = await json<Downloaded>(await call(org.member, "GET", base), 200);
    expect(full.blob).toMatchObject({ id: blobId, contentType: "image/jpeg", sizeBytes: fullBytes.length });
    expect(await json<Downloaded>(await call(org.member, "GET", `${base}?variant=original`), 200)).toMatchObject({ blob: { id: blobId } });
    const thumbRes = await call(org.member, "GET", `${base}?variant=thumbnail`);
    expect(thumbRes.headers.get("cache-control")).toBe("no-store");
    const thumb = await json<Downloaded>(thumbRes, 200);
    expect(thumb.blob).toMatchObject({ id: thumbnailBlobId, contentType: "image/webp", sizeBytes: thumbBytes.length });
    const fetched = await target().external(thumb.download.url);
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(thumbBytes);

    const plain = await addMedia(org.admin, room.id, "image/png");
    expect(plain.hasThumbnail).toBe(false);
    const fallback = await json<Downloaded>(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}/media/${plain.id}/download?variant=thumbnail`), 200);
    expect(fallback.blob.id).toBe(plain.blobId);
    await expectErrorEnvelope(await call(org.member, "GET", `${base}?variant=huge`), "invalid_request");
  });

  test("a bad thumbnail is refused with the photo, and nothing is attached", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const photo = () => upload(org.admin, bytesOf("image/jpeg"), "image/jpeg");
    const attachWith = async (blobId: string, thumbnailBlobId: unknown) =>
      call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/media`, { blobId, thumbnailBlobId });

    const tooBig = await upload(org.admin, bytesOf("image/webp", MAX_THUMBNAIL_BYTES + 1), "image/webp", "thumb.webp");
    await expectErrorEnvelope(await attachWith(await photo(), tooBig), "payload_too_large");
    const pdf = await upload(org.admin, bytesOf("application/pdf"), "application/pdf", "thumb.pdf");
    await expectErrorEnvelope(await attachWith(await photo(), pdf), "unsupported_media_type");
    const foreign = await upload(other.admin, bytesOf("image/webp"), "image/webp", "thumb.webp");
    await expectErrorEnvelope(await attachWith(await photo(), foreign), "not_found");
    // Only the uploader may publish a blob, so a colleague's upload in the same org is 404 too.
    const colleagues = await upload(org.member, bytesOf("image/webp"), "image/webp", "thumb.webp");
    await expectErrorEnvelope(await attachWith(await photo(), colleagues), "not_found");
    await expectErrorEnvelope(await attachWith(await photo(), Bun.randomUUIDv7()), "not_found");

    const fieldOf = async (res: Response) => (await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.field);
    const same = await photo();
    expect(await fieldOf(await attachWith(same, same))).toEqual(["/thumbnailBlobId"]);
    expect(await fieldOf(await attachWith(await photo(), "not-a-uuid"))).toEqual(["/thumbnailBlobId"]);
    // A malformed thumbnail id is a 400 before the photo is looked up.
    expect(await fieldOf(await attachWith(Bun.randomUUIDv7(), "not-a-uuid"))).toEqual(["/thumbnailBlobId"]);
    const video = await upload(org.admin, bytesOf("video/mp4"), "video/mp4", "tour.mp4");
    const smallThumb = await upload(org.admin, bytesOf("image/webp"), "image/webp", "thumb.webp");
    expect(await fieldOf(await attachWith(video, smallThumb))).toEqual(["/thumbnailBlobId"]);

    expect(await list(org.member, room.id)).toEqual([]);
    // A null thumbnail is the same as none.
    expect(await json<RoomMedia>(await attachWith(await photo(), null), 201)).toMatchObject({ hasThumbnail: false });
  });

  test("archiving keeps media listable and downloadable; attach is 409, reorder and delete still work", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const a = await addMedia(org.admin, room.id);
    const b = await addMedia(org.admin, room.id, "image/png");
    await json(await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/archive`), 200);
    expect((await list(org.member, room.id)).map((m) => m.id)).toEqual([a.id, b.id]);
    await json(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}/media/${a.id}/download`), 200);
    const blobId = await upload(org.admin, bytesOf("image/jpeg"), "image/jpeg");
    await expectErrorEnvelope(await attach(org.admin, room.id, blobId), "conflict");
    await json(await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/media/reorder`, { mediaIds: [b.id, a.id] }), 200);
    expect((await call(org.admin, "DELETE", `/v1/calendar/rooms/${room.id}/media/${a.id}`)).status).toBe(204);
    const archived = await getRoom(org.member, room.id);
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.coverMediaId).toBe(b.id);
  });

  test("a bad body or path is 400 invalid_request", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    for (const body of [{}, { blobId: "not-a-uuid" }, { blobId: Bun.randomUUIDv7(), kind: "image" }, "text"]) {
      await expectErrorEnvelope(await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/media`, body), "invalid_request");
    }
    await expectErrorEnvelope(await call(org.member, "GET", "/v1/calendar/rooms/not-a-uuid/media"), "invalid_request");
    await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}/media/not-a-uuid/download`), "invalid_request");
    await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/rooms/${Bun.randomUUIDv7()}/media`), "not_found");
  });
});
