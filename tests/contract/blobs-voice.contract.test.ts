// W4-24 acceptance, plan behaviour 14: a voice recording declared audio/webm or audio/mp4 is sniffed,
// stored and signed with its audio type, so <audio> gets the right Content-Type. The same bytes
// declared video/webm are signed as application/octet-stream. Server only (describeContract "blobs").
// Fixtures in fixtures/voice/ are ffmpeg output; the lead adds real Chrome recordings to that folder
// and lists them in VOICE_FILES. Written by the lead before the build; do not edit to make them pass.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { createChannel, send } from "./chat-fixtures.ts";
import { describeContract, type ContractTarget } from "./harness.ts";
import { api, json, orgWithRoles } from "./org-fixtures.ts";

/** The recordings to sign and download, each uploaded with its real bytes under `contentType`. */
const VOICE_FILES: { file: string; contentType: string }[] = [
  { file: "ffmpeg-opus-live.webm", contentType: "audio/webm" },
  { file: "ffmpeg-aac-fragmented.mp4", contentType: "audio/mp4" },
  { file: "ffmpeg-aac.m4a", contentType: "audio/mp4" },
  { file: "chrome-151-opus.webm", contentType: "audio/webm" },
  { file: "chrome-151-opus.mp4", contentType: "audio/mp4" },
];

const RECORDING_DIR = new URL("./fixtures/voice/", import.meta.url);

/** Creates, uploads and completes a blob of `bytes` declared as `contentType`; returns its id. */
async function uploadedBlob(
  target: ContractTarget,
  cookie: string,
  bytes: Uint8Array,
  contentType: string,
  filename: string,
): Promise<string> {
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const created = await json<{ blob: { id: string }; upload: { url: string; headers: { name: string; value: string }[] } }>(
    await api(target, "POST", "/v1/blobs", { cookie, body: { filename, contentType, sizeBytes: bytes.length, sha256 } }),
    201,
  );
  const headers: Record<string, string> = {};
  for (const h of created.upload.headers) headers[h.name] = h.value;
  expect((await target.external(created.upload.url, { method: "PUT", headers, body: bytes })).status).toBe(200);
  await json(await api(target, "POST", `/v1/blobs/${created.blob.id}/complete`, { cookie }), 200);
  return created.blob.id;
}

/** The download answer for `blobId` as read through the conversation `channelId` by `cookie`. */
async function downloadAnswer(
  target: ContractTarget,
  cookie: string,
  channelId: string,
  blobId: string,
): Promise<{ blob: { id: string; contentType: string }; download: { method: string; url: string } }> {
  const res = await api(target, "GET", `/v1/conversations/${channelId}/attachments/${blobId}/download`, { cookie });
  expect(res.status).toBe(200);
  return (await res.json()) as { blob: { id: string; contentType: string }; download: { method: string; url: string } };
}

describeContract("blobs", (target) => {
  for (const { file, contentType } of VOICE_FILES) {
    test(`a ${file} recording declared ${contentType} is signed as ${contentType}, and the download is the upload`, async () => {
      const org = await orgWithRoles(target());
      const channel = await createChannel(target(), org.member, [org.admin.userId]);
      const bytes = new Uint8Array(readFileSync(new URL(file, RECORDING_DIR)));
      const filename = `voice${file.slice(file.lastIndexOf("."))}`;
      const blobId = await uploadedBlob(target(), org.member.cookie, bytes, contentType, filename);
      await json(await send(target(), org.member, channel.id, { body: "", attachmentIds: [blobId] }), 201);

      const body = await downloadAnswer(target(), org.admin.cookie, channel.id, blobId);
      expect(body.blob.id).toBe(blobId);
      expect(body.blob.contentType).toBe(contentType);
      expect(body.download.method).toBe("GET");
      // The type is signed only when the sniffed type matches the declared one, so this proves the sniff.
      expect(new URL(body.download.url).searchParams.get("response-content-type")).toBe(contentType);

      const fetched = await target().external(body.download.url);
      expect(fetched.status).toBe(200);
      expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(bytes);
    });
  }

  test("the opus recording declared video/webm is signed as application/octet-stream", async () => {
    const org = await orgWithRoles(target());
    const channel = await createChannel(target(), org.member, [org.admin.userId]);
    const bytes = new Uint8Array(readFileSync(new URL("ffmpeg-opus-live.webm", RECORDING_DIR)));
    const blobId = await uploadedBlob(target(), org.member.cookie, bytes, "video/webm", "voice.webm");
    await json(await send(target(), org.member, channel.id, { body: "", attachmentIds: [blobId] }), 201);

    const body = await downloadAnswer(target(), org.admin.cookie, channel.id, blobId);
    expect(body.blob.contentType).toBe("video/webm");
    expect(new URL(body.download.url).searchParams.get("response-content-type")).toBe("application/octet-stream");
  });
});
