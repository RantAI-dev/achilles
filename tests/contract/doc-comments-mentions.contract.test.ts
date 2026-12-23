// Docs comments: who may be mentioned, the one answer for everyone else, and the candidate lists for a
// member and for a guest. Written before the build; do not edit to make them pass. Numbers (P) are rows
// of this file.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import {
  candidatePages,
  candidates,
  createThread,
  docsPath,
  editComment,
  fieldsOf,
  granted,
  joinedAs,
  listComments,
  listThreads,
  namedPerson,
  notifyMentions,
  reply,
  send,
  threadInput,
} from "./doc-comments-fixtures.ts";
import { deleteGrant, grant, grantWithId, ownedDoc, setGrantRole } from "./crdt-fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { deactivateInDb, type Person, person } from "./org-fixtures.ts";

setDefaultTimeout(90_000);

/** The error of a 400 naming `field`, without the request id: every bad mention must give this same value. */
async function refusal(res: Response, field: string): Promise<unknown> {
  const envelope = await expectErrorEnvelope(res, "invalid_request");
  expect(fieldsOf(envelope)).toEqual([field]);
  return { ...envelope.error, requestId: "" };
}

/** A document with a named owner-side set: who is in the mention set and who is not. */
async function directory(t: ContractTarget) {
  const { owner, asset } = await ownedDoc(t);
  const named = async (name: string, role: "viewer" | "commenter" | "editor" | null, orgRole: "member" | "guest" = "member") => {
    const who = await namedPerson(t, owner.orgId, name, orgRole);
    if (role !== null) await grant(t, owner, asset.id, who, role);
    return who;
  };
  const caller = await named("Adam Caller", "editor");
  const viewer = await named("Aaron Viewer", "viewer");
  const bella = await named("Bella Commenter", "commenter");
  const carl = await named("Carl Guest", "commenter", "guest");
  const dina = await named("Dina Nobody", null);
  const eli = await named("Eli Gone", "commenter");
  await deactivateInDb(t, owner.orgId, eli.userId);
  return { owner, assetId: asset.id, caller, viewer, bella, carl, dina, eli };
}

const entry = (who: Person, displayName: string, isGuest = false) => ({ id: who.userId, displayName, isGuest });

describeContract("docs.comments", (target) => {
  describe("mentions", () => {
    test("P1: an unknown id, another organization, a deactivated member, no access and a viewer get one identical refusal", async () => {
      const t = target();
      const d = await directory(t);
      const stranger = await person(t, "owner");
      const thread = await createThread(t, d.caller, d.assetId);
      const replies = docsPath(d.assetId, `/comment-threads/${thread.id}/comments`);
      const bad = [Bun.randomUUIDv7(), stranger.userId, d.eli.userId, d.dina.userId, d.viewer.userId];

      const answers: unknown[] = [];
      for (const id of bad) {
        // One bad id beside a good one refuses the whole request.
        for (const mentionUserIds of [[id], [d.bella.userId, id]]) {
          answers.push(
            await refusal(await send(t, d.caller, "POST", docsPath(d.assetId, "/comment-threads"), threadInput({ mentionUserIds })), "/mentionUserIds"),
            await refusal(await send(t, d.caller, "POST", replies, { body: "x", mentionUserIds }), "/mentionUserIds"),
            await refusal(await editComment(t, d.caller, d.assetId, thread.rootComment.id, { body: "x", mentionUserIds }), "/mentionUserIds"),
          );
        }
      }
      for (const answer of answers) expect(answer).toEqual(answers[0]);
      expect((await listThreads(t, d.owner, d.assetId, "?status=all")).data.map((x) => x.id)).toEqual([thread.id]);
      expect((await listComments(t, d.owner, d.assetId, thread.id)).data.map((c) => c.body)).toEqual([thread.rootComment.body]);
    });

    test("P2: POST /mentions takes a viewer, and refuses everyone outside the document with one answer on /userIds", async () => {
      const t = target();
      const d = await directory(t);
      const stranger = await person(t, "owner");
      expect((await notifyMentions(t, d.caller, d.assetId, [d.viewer.userId, d.carl.userId, d.caller.userId])).status).toBe(204);
      const answers: unknown[] = [];
      for (const id of [Bun.randomUUIDv7(), stranger.userId, d.eli.userId, d.dina.userId]) {
        answers.push(await refusal(await notifyMentions(t, d.caller, d.assetId, [id]), "/userIds"));
        answers.push(await refusal(await notifyMentions(t, d.caller, d.assetId, [d.bella.userId, id]), "/userIds"));
      }
      for (const answer of answers) expect(answer).toEqual(answers[0]);
    });

    test("P3: the caller's own id is accepted and stored, and a create without mentionUserIds has none", async () => {
      const t = target();
      const d = await directory(t);
      const mine = await createThread(t, d.caller, d.assetId, { mentionUserIds: [d.caller.userId] });
      expect(mine.rootComment.mentions).toEqual([{ id: d.caller.userId, displayName: "Adam Caller" }]);
      const none = await createThread(t, d.caller, d.assetId);
      expect(none.rootComment.mentions).toEqual([]);
      expect((await reply(t, d.bella, d.assetId, none.id)).mentions).toEqual([]);
    });
  });

  describe("candidates", () => {
    test("P4: a member sees people who hold the scope's role, by name, without email and without themselves", async () => {
      const t = target();
      const d = await directory(t);
      const owner = entry(d.owner, "Contract User");

      const comments = await candidates(t, d.caller, d.assetId, "?scope=comments");
      expect(comments).toEqual({ data: [entry(d.bella, "Bella Commenter"), entry(d.carl, "Carl Guest", true), owner], nextCursor: null });
      const document = await candidates(t, d.caller, d.assetId, "?scope=document");
      expect(document.data).toEqual([
        entry(d.viewer, "Aaron Viewer"),
        entry(d.bella, "Bella Commenter"),
        entry(d.carl, "Carl Guest", true),
        owner,
      ]);
      expect((await candidates(t, d.caller, d.assetId, "?scope=comments&q=Bella")).data).toEqual([entry(d.bella, "Bella Commenter")]);
      for (const q of ["Aaron", "Dina", "Eli", "Adam", "Nobody%20At%20All"]) {
        expect((await candidates(t, d.caller, d.assetId, `?scope=comments&q=${q}`)).data).toEqual([]);
      }
      // A commenter gets the same list, without themselves.
      expect((await candidates(t, d.bella, d.assetId, "?scope=comments")).data.map((p) => p.displayName)).toEqual([
        "Adam Caller",
        "Carl Guest",
        "Contract User",
      ]);
    });

    test("P5: ten a page, and following the cursor gives every person once", async () => {
      const t = target();
      const { owner, asset } = await ownedDoc(t);
      const caller = await joinedAs(t, owner, asset.id, "commenter");
      const ids = [owner.userId];
      for (let i = 0; i < 14; i++) ids.push(await granted(t, owner, asset.id, "commenter"));

      const pages = await candidatePages(t, caller, asset.id);
      expect(pages.map((p) => p.data.length)).toEqual([10, 5]);
      expect(pages.flatMap((p) => p.data.map((x) => x.id)).sort()).toEqual([...ids].sort());
    });

    test("P6: many matching names without access leave short pages, and nobody with access is missed", async () => {
      const t = target();
      const { owner, asset } = await ownedDoc(t);
      const caller = await joinedAs(t, owner, asset.id, "commenter");
      for (let i = 0; i < 205; i++) await t.fixtures.createUser({ orgId: owner.orgId, role: "member" });
      const last = await namedPerson(t, owner.orgId, "Zed Last");
      await grant(t, owner, asset.id, last, "commenter");

      const pages = await candidatePages(t, caller, asset.id);
      expect(pages.length).toBeGreaterThan(1);
      for (const page of pages) expect(page.data.length).toBeLessThanOrEqual(10);
      expect(pages[0].data.map((x) => x.id)).not.toContain(last.userId);
      expect(pages.flatMap((p) => p.data.map((x) => x.id)).sort()).toEqual([owner.userId, last.userId].sort());
    });

    test("P7: a guest sees only the owner and people who wrote a comment and still hold the role", async () => {
      const t = target();
      const { owner, asset } = await ownedDoc(t);
      const guest = await namedPerson(t, owner.orgId, "Gina Guest", "guest");
      const guestGrant = await grantWithId(t, owner, asset.id, guest, "commenter");
      const join = async (name: string, role: "commenter" | "editor") => {
        const who = await namedPerson(t, owner.orgId, name);
        return { who, grantId: await grantWithId(t, owner, asset.id, who, role) };
      };
      const ann = await join("Ann Author", "commenter");
      const ben = await join("Ben Replier", "editor");
      const cam = await join("Cam Silent", "commenter");
      const dee = await join("Dee Gone", "commenter");
      const eve = await join("Eve Lowered", "commenter");
      const thread = await createThread(t, ann.who, asset.id);
      for (const author of [ben, dee, eve]) await reply(t, author.who, asset.id, thread.id);
      await deleteGrant(t, owner, asset.id, dee.grantId);
      await setGrantRole(t, owner, asset.id, eve.grantId, "viewer");

      const expected = [entry(ann.who, "Ann Author"), entry(ben.who, "Ben Replier"), entry(owner, "Contract User")];
      expect(await candidates(t, guest, asset.id)).toEqual({ data: expected, nextCursor: null });
      for (const q of ["Cam", "Dee", "Eve", "Gina"]) {
        expect((await candidates(t, guest, asset.id, `?scope=comments&q=${q}`)).data).toEqual([]);
      }

      // The same set bounds what a guest may mention.
      const path = docsPath(asset.id, "/comment-threads");
      const made = await createThread(t, guest, asset.id, { mentionUserIds: [owner.userId, ann.who.userId, guest.userId] });
      expect(made.rootComment.mentions.length).toBe(3);
      const answers: unknown[] = [];
      for (const id of [Bun.randomUUIDv7(), cam.who.userId, dee.who.userId, eve.who.userId]) {
        answers.push(await refusal(await send(t, guest, "POST", path, threadInput({ mentionUserIds: [id] })), "/mentionUserIds"));
      }
      for (const answer of answers) expect(answer).toEqual(answers[0]);
      // Writing did not add the guest to their own list.
      expect((await candidates(t, guest, asset.id)).data).toEqual(expected);

      // In the document scope an editor guest also sees an author who may only view now.
      await setGrantRole(t, owner, asset.id, guestGrant, "editor");
      expect((await candidates(t, guest, asset.id, "?scope=document")).data).toEqual([...expected, entry(eve.who, "Eve Lowered")]);
      await refusal(await notifyMentions(t, guest, asset.id, [cam.who.userId]), "/userIds");
      expect((await notifyMentions(t, guest, asset.id, [eve.who.userId])).status).toBe(204);
    });

    test("P8: unrelated members change nothing in a guest's pages or cursors", async () => {
      const t = target();
      const { owner, asset } = await ownedDoc(t);
      const guest = await joinedAs(t, owner, asset.id, "commenter", "guest");
      const ids = [owner.userId];
      for (let i = 0; i < 12; i++) {
        const author = await joinedAs(t, owner, asset.id, "commenter");
        await createThread(t, author, asset.id);
        ids.push(author.userId);
      }

      const before = await candidatePages(t, guest, asset.id);
      expect(before.map((p) => p.data.length)).toEqual([10, 3]);
      expect(before.flatMap((p) => p.data.map((x) => x.id)).sort()).toEqual([...ids].sort());

      // Names before and after every author's, with and without access, none of whom wrote.
      for (const name of ["Aaa Unrelated", "Contract Tser", "Contract Usera", "Zzz Unrelated"]) {
        await namedPerson(t, owner.orgId, name);
        await grant(t, owner, asset.id, await namedPerson(t, owner.orgId, name), "commenter");
      }
      for (let i = 0; i < 12; i++) await granted(t, owner, asset.id, "commenter");

      expect(await candidatePages(t, guest, asset.id)).toEqual(before);
      expect(await candidates(t, guest, asset.id, "?scope=comments&q=Aaa")).toEqual({ data: [], nextCursor: null });
    });
  });
});
