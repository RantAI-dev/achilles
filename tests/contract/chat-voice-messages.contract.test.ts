// W4-24 acceptance, plan behaviours 15 to 24 as HTTP sees them: the `attachments` field of
// POST /v1/conversations/{id}/messages (durationMs and waveform on a voice message), its error paths
// and the idempotency rules. Runs on the server and on the demo transport, so it uses only the
// fixtures and endpoints both support. Blobs are declared audio/webm with text bytes: the audio check
// reads the declared type (plan decision 12). Written by the lead before the build; do not edit to make
// them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import {
  type Attachment,
  createChannel,
  getConversation,
  key,
  type Message,
  messagesPage,
  type Page,
  pendingBlob,
  type ReadyBlob,
  readyBlob,
  say,
  send,
} from "./chat-fixtures.ts";
import { freshIp, WEB_ORIGIN } from "./fixtures.ts";
import { api, json, orgWithRoles, type Person, person } from "./org-fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";

setDefaultTimeout(60_000);

/** A 34-bar waveform: one integer from 0 to 255 per bar. */
const WAVEFORM = [
  0, 12, 40, 77, 120, 151, 180, 201, 222, 240, 255, 230, 190, 160, 128, 96, 64, 33, 18, 9, 4, 0, 14, 60, 110, 170, 210, 250,
  200, 140, 90, 50, 20, 7,
];
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const FOUR_KEYS = ["blobId", "contentType", "filename", "sizeBytes"];

/** An attachment as a voice message carries it: the four keys, plus the media keys when they are set. */
interface VoiceAttachment extends Attachment {
  durationMs?: number;
  waveform?: number[];
}

type SentMessage = Omit<Message, "attachments"> & { attachments: VoiceAttachment[] };

function attachmentOf(voice: ReadyBlob, media: { durationMs?: number; waveform?: number[] } = {}): VoiceAttachment {
  return { blobId: voice.id, filename: voice.filename, contentType: voice.contentType, sizeBytes: voice.sizeBytes, ...media };
}

/** The `{ field, code }` of every error in a 400 invalid_request answer. */
async function fieldErrors(res: Response): Promise<{ field: string; code: string }[]> {
  const body = await expectErrorEnvelope(res, "invalid_request");
  return (body.error.errors ?? []).map((e) => ({ field: e.field, code: e.code }));
}

/** POST with a raw JSON body, for the text JSON.stringify cannot write (`1.0` stays `1.0`). */
function sendRaw(target: ContractTarget, who: Person, conversationId: string, rawJson: string): Promise<Response> {
  return target.fetch(`/v1/conversations/${conversationId}/messages`, {
    method: "POST",
    headers: {
      "x-forwarded-for": freshIp(),
      origin: WEB_ORIGIN,
      cookie: `achilles_session=${who.cookie}`,
      "content-type": "application/json",
      "idempotency-key": key(),
    },
    body: rawJson,
  });
}

function repliesPage(target: ContractTarget, who: Person, conversationId: string, rootId: string): Promise<Response> {
  return api(target, "GET", `/v1/conversations/${conversationId}/messages/${rootId}/replies`, { cookie: who.cookie });
}

describeContract("chat", (target) => {
  /** Three members of a channel, and a blob the member uploaded as a voice recording. */
  async function voiceRoom() {
    const org = await orgWithRoles(target());
    const channel = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);
    const voice = await readyBlob(target(), org.member, "voice.webm", "audio/webm");
    return { org, channel, voice };
  }

  test("B23: a voice send with an empty body answers 201 with durationMs and waveform, and history returns them", async () => {
    const { org, channel, voice } = await voiceRoom();
    const sent = await json<SentMessage>(
      await send(target(), org.member, channel.id, { body: "", attachments: [{ blobId: voice.id, durationMs: 14_250, waveform: WAVEFORM }] }),
      201,
    );
    expect(sent.body).toBe("");
    expect(sent.attachments).toEqual([attachmentOf(voice, { durationMs: 14_250, waveform: WAVEFORM })]);
    const history = await json<Page<SentMessage>>(await messagesPage(target(), org.owner, channel.id), 200);
    expect(history.data.find((m) => m.id === sent.id)?.attachments).toEqual([
      attachmentOf(voice, { durationMs: 14_250, waveform: WAVEFORM }),
    ]);
  });

  test("B23: a voice send with only durationMs answers 201, and the waveform key is absent", async () => {
    const { org, channel, voice } = await voiceRoom();
    const sent = await json<SentMessage>(
      await send(target(), org.member, channel.id, { body: "", attachments: [{ blobId: voice.id, durationMs: 14_250 }] }),
      201,
    );
    expect(sent.attachments).toEqual([attachmentOf(voice, { durationMs: 14_250 })]);
    expect(Object.keys(sent.attachments[0]).sort()).toEqual([...FOUR_KEYS, "durationMs"].sort());
  });

  test("B23: an attachment without media has exactly the four keys, with or without explicit nulls", async () => {
    const { org, channel, voice } = await voiceRoom();
    const legacy = await json<SentMessage>(
      await send(target(), org.member, channel.id, { body: "legacy", attachmentIds: [voice.id] }),
      201,
    );
    const nulls = await json<SentMessage>(
      await send(target(), org.member, channel.id, {
        body: "nulls",
        attachments: [{ blobId: voice.id, durationMs: null, waveform: null }],
      }),
      201,
    );
    for (const msg of [legacy, nulls]) {
      expect(msg.attachments.map((a) => Object.keys(a).sort())).toEqual([FOUR_KEYS]);
    }
    const history = await json<Page<SentMessage>>(await messagesPage(target(), org.owner, channel.id), 200);
    for (const id of [legacy.id, nulls.id]) {
      const listed = history.data.find((m) => m.id === id);
      expect(listed?.attachments.map((a) => Object.keys(a).sort())).toEqual([FOUR_KEYS]);
    }
  });

  test("B23: a voice reply carries durationMs and waveform on the thread page", async () => {
    const { org, channel, voice } = await voiceRoom();
    const root = await say(target(), org.member, channel.id, "root");
    const reply = await json<SentMessage>(
      await send(target(), org.member, channel.id, {
        body: "",
        threadRootId: root.id,
        attachments: [{ blobId: voice.id, durationMs: 9_000, waveform: WAVEFORM }],
      }),
      201,
    );
    const page = await json<Page<SentMessage>>(await repliesPage(target(), org.owner, channel.id, root.id), 200);
    expect(page.data.find((m) => m.id === reply.id)?.attachments).toEqual([
      attachmentOf(voice, { durationMs: 9_000, waveform: WAVEFORM }),
    ]);
  });

  test("B15: attachments and attachmentIds together are 400 at /attachments; null or [] alone means none", async () => {
    const { org, channel, voice } = await voiceRoom();
    const post = (extra: Record<string, unknown>) => send(target(), org.member, channel.id, { body: "x", ...extra });
    expect(await fieldErrors(await post({ attachments: [{ blobId: voice.id }], attachmentIds: [voice.id] }))).toContainEqual({
      field: "/attachments",
      code: "invalid",
    });
    expect(await fieldErrors(await post({ attachments: [], attachmentIds: [] }))).toContainEqual({
      field: "/attachments",
      code: "invalid",
    });
    expect((await json<SentMessage>(await post({ attachments: [] }), 201)).attachments).toEqual([]);
    expect((await json<SentMessage>(await post({ attachments: null }), 201)).attachments).toEqual([]);
    const withIds = await json<SentMessage>(await post({ attachments: null, attachmentIds: [voice.id] }), 201);
    expect(withIds.attachments.map((a) => a.blobId)).toEqual([voice.id]);
  });

  test("B16: attachments must be an array of at most 10 items; 11 items fail before any item is checked", async () => {
    const { org, channel } = await voiceRoom();
    const post = (attachments: unknown) => send(target(), org.member, channel.id, { body: "x", attachments });
    for (const value of ["x", 5, true, {}]) {
      expect(await fieldErrors(await post(value)), JSON.stringify(value)).toContainEqual({ field: "/attachments", code: "invalid" });
    }
    const eleven = Array.from({ length: 11 }, () => ({ blobId: "not-a-uuid" }));
    expect(await fieldErrors(await post(eleven))).toEqual([{ field: "/attachments", code: "too_many" }]);

    const ten: { blobId: string }[] = [];
    for (let i = 0; i < 10; i++) ten.push({ blobId: (await readyBlob(target(), org.member)).id });
    const sent = await json<SentMessage>(await post(ten), 201);
    expect(sent.attachments.map((a) => a.blobId)).toEqual(ten.map((a) => a.blobId));
  });

  test("B17: an item that is not an object, or carries another key, is 400 at /attachments/{i}", async () => {
    const { org, channel, voice } = await voiceRoom();
    const post = (attachments: unknown) => send(target(), org.member, channel.id, { body: "x", attachments });
    expect(await fieldErrors(await post(["x"]))).toContainEqual({ field: "/attachments/0", code: "invalid" });
    expect(await fieldErrors(await post([5]))).toContainEqual({ field: "/attachments/0", code: "invalid" });
    expect(await fieldErrors(await post([{ blobId: voice.id, foo: 1 }]))).toContainEqual({ field: "/attachments/0", code: "invalid" });
  });

  test("B18: blobId is required, a UUID that is not nil, and unique within the message", async () => {
    const { org, channel, voice } = await voiceRoom();
    const post = (attachments: unknown) => send(target(), org.member, channel.id, { body: "x", attachments });
    for (const item of [{ durationMs: 5 }, { blobId: 12 }, { blobId: "not-a-uuid" }, { blobId: NIL_UUID }]) {
      expect(await fieldErrors(await post([item])), JSON.stringify(item)).toContainEqual({
        field: "/attachments/0/blobId",
        code: "invalid",
      });
    }
    expect(await fieldErrors(await post([{ blobId: voice.id }, { blobId: voice.id }]))).toContainEqual({
      field: "/attachments/1/blobId",
      code: "duplicate",
    });
  });

  test("B19: durationMs is absent or null for no length, and an integer from 1 to 86400000 otherwise", async () => {
    const { org, channel, voice } = await voiceRoom();
    const post = (durationMs: unknown) => send(target(), org.member, channel.id, { body: "", attachments: [{ blobId: voice.id, durationMs }] });
    for (const value of [1, 86_400_000]) {
      expect((await json<SentMessage>(await post(value), 201)).attachments).toEqual([attachmentOf(voice, { durationMs: value })]);
    }
    expect((await json<SentMessage>(await post(null), 201)).attachments).toEqual([attachmentOf(voice)]);
    for (const value of [0, -1, 86_400_001, 1.5, "5", true]) {
      expect(await fieldErrors(await post(value)), JSON.stringify(value)).toContainEqual({
        field: "/attachments/0/durationMs",
        code: "invalid",
      });
    }
    const rawOnePointZero = `{"body":"","attachments":[{"blobId":"${voice.id}","durationMs":1.0}]}`;
    expect(await fieldErrors(await sendRaw(target(), org.member, channel.id, rawOnePointZero))).toContainEqual({
      field: "/attachments/0/durationMs",
      code: "invalid",
    });
  });

  test("B20: waveform is absent or null for no waveform, and 1 to 256 integers from 0 to 255 otherwise", async () => {
    const { org, channel, voice } = await voiceRoom();
    const post = (waveform: unknown) => send(target(), org.member, channel.id, { body: "", attachments: [{ blobId: voice.id, waveform }] });
    const full = Array.from({ length: 256 }, (_, i) => i);
    for (const value of [[7], [0, 255], full]) {
      expect((await json<SentMessage>(await post(value), 201)).attachments).toEqual([attachmentOf(voice, { waveform: value })]);
    }
    expect((await json<SentMessage>(await post(null), 201)).attachments).toEqual([attachmentOf(voice)]);

    for (const value of [[], 5, "x", {}]) {
      expect(await fieldErrors(await post(value)), JSON.stringify(value)).toContainEqual({
        field: "/attachments/0/waveform",
        code: "invalid",
      });
    }
    const tooLong = Array.from({ length: 257 }, (_, i) => i % 256);
    expect(await fieldErrors(await post(tooLong))).toContainEqual({ field: "/attachments/0/waveform", code: "invalid" });

    for (const entry of [-1, 256, 1.5, "3", null]) {
      expect(await fieldErrors(await post([1, entry, 2])), JSON.stringify(entry)).toContainEqual({
        field: "/attachments/0/waveform/1",
        code: "invalid",
      });
    }
    // One error per attachment: the first bad entry is reported and the rest are not.
    expect(await fieldErrors(await post([1, -1, 300]))).toEqual([{ field: "/attachments/0/waveform/1", code: "invalid" }]);
  });

  test("B21: the existing blob checks report at /attachments/{i}/blobId, and at /attachmentIds/{i} for the old field", async () => {
    const { org, channel } = await voiceRoom();
    const pending = await pendingBlob(target(), org.member);
    const foreign = await readyBlob(target(), await person(target(), "member"));
    const unknown = Bun.randomUUIDv7();
    for (const blobId of [pending, foreign.id, unknown]) {
      expect(await fieldErrors(await send(target(), org.member, channel.id, { body: "x", attachments: [{ blobId }] }))).toContainEqual({
        field: "/attachments/0/blobId",
        code: "invalid",
      });
    }
    expect(await fieldErrors(await send(target(), org.member, channel.id, { body: "x", attachmentIds: [pending] }))).toContainEqual({
      field: "/attachmentIds/0",
      code: "invalid",
    });
  });

  test("B22: durationMs or waveform on a blob that is not audio is 400 at /attachments/0, and nothing is written", async () => {
    const { org, channel } = await voiceRoom();
    const text = await readyBlob(target(), org.member, "notes.txt", "text/plain");
    const before = (await getConversation(target(), org.member, channel.id)).lastSeq;
    for (const item of [
      { blobId: text.id, durationMs: 5_000 },
      { blobId: text.id, waveform: [1, 2, 3] },
    ]) {
      const res = await send(target(), org.member, channel.id, { body: "", attachments: [item] });
      expect(await fieldErrors(res), JSON.stringify(item)).toContainEqual({ field: "/attachments/0", code: "invalid" });
    }
    expect((await getConversation(target(), org.member, channel.id)).lastSeq).toBe(before);
    // Without media the same text blob is an ordinary attachment.
    await json(await send(target(), org.member, channel.id, { body: "", attachments: [{ blobId: text.id }] }), 201);
  });

  test("B24: a replay with the same media returns the original 201, and different media under the same key is 409", async () => {
    const { org, channel, voice } = await voiceRoom();
    const k = key();
    const media = [{ blobId: voice.id, durationMs: 14_250, waveform: WAVEFORM }];
    const first = await json<SentMessage>(await send(target(), org.member, channel.id, { body: "", attachments: media }, k), 201);
    const again = await json<SentMessage>(await send(target(), org.member, channel.id, { body: "", attachments: media }, k), 201);
    expect(again).toEqual(first);
    const otherDuration = [{ blobId: voice.id, durationMs: 14_251, waveform: WAVEFORM }];
    await expectErrorEnvelope(await send(target(), org.member, channel.id, { body: "", attachments: otherDuration }, k), "conflict");
    const otherWaveform = [{ blobId: voice.id, durationMs: 14_250, waveform: [...WAVEFORM.slice(1), 0] }];
    await expectErrorEnvelope(await send(target(), org.member, channel.id, { body: "", attachments: otherWaveform }, k), "conflict");
  });

  test("B24: attachments [{blobId}] and attachmentIds [blobId] hash the same, so one key replays across the two forms", async () => {
    const { org, channel, voice } = await voiceRoom();
    const k = key();
    const first = await json<SentMessage>(
      await send(target(), org.member, channel.id, { body: "files", attachments: [{ blobId: voice.id }] }, k),
      201,
    );
    const again = await json<SentMessage>(await send(target(), org.member, channel.id, { body: "files", attachmentIds: [voice.id] }, k), 201);
    expect(again).toEqual(first);
  });
});
