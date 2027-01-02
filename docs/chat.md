# Chat engine (W1-7, W2-1)

Real-time conversations and messages over HTTP (`/v1/conversations*`) and the W1-6 WebSocket
([docs/realtime.md](realtime.md)).

## Conversations and tenancy

- `channel` and `dm` belong to the creator's organization (`conversations.org_id`).
- `ext_dm` joins two accepted external contacts across two organizations (`conversations.org_id` is
  `NULL`). Each member's `conversation_members` row and `permission_tuples` row live in that
  member's own organization. Because a user may belong to multiple organizations, `ext_dm` is keyed
  by both `(org_id, user_id)` pairs.
- Single-conversation access is decided by `PermissionService::check` on `conversation:{id}` for
  `member`. Guests hold a direct `guest:{userId}` tuple only and never gain access through a
  userset tuple.

## Wire shapes

All payloads are `camelCase`; timestamps are UTC `YYYY-MM-DDTHH:MM:SS.mmmZ`.

- `Conversation`:
  `{ id, kind ("channel" | "dm" | "ext_dm"), name (string | null), description, peer ({ userId, displayName } | null), hasExternalGuests, memberCount, lastSeq, lastReadSeq, unreadCount, lastMessageAt (string | null), createdAt, updatedAt, archivedAt (string | null), archivedBy (string | null) }`
  (`lastReadSeq`, `unreadCount`, and `peer` are computed for the caller).
- `Message`:
  `{ id, conversationId, seq, senderId, body, attachments: [{ blobId, filename, contentType, sizeBytes, durationMs?, waveform? }], createdAt }`
  (`durationMs` and `waveform` are absent unless the sender set them, W4-24)
- `Member`:
  `{ userId, displayName, isGuest, isExternal, isActive }`
- `ReadState`:
  `{ conversationId, lastReadSeq, unreadCount }`

## HTTP contract

Every endpoint requires an authenticated session (`achilles_session` cookie) and mutating routes pass
the `Origin` guard. Requests use a 64 KiB body limit and reject unknown JSON fields (`400
invalid_request`). On `/v1/conversations/{id}*`, authorization and `PermissionService::check` run
before request body validation so non-members receive `404 not_found` without learning anything
about the conversation.

Body text is trimmed of leading and trailing whitespace; `\n` and `\t` are allowed, any other
control character is `400` on `/body`, and length over 4,000 characters is `400`.

1. `GET /v1/conversations?limit&cursor` -> `200 { data: Conversation[], nextCursor }`
   Lists only the caller's conversations, ordered by `lastMessageAt` desc `NULLS LAST`, `createdAt`
   desc, `id` desc (opaque keyset cursor). `limit` defaults to `50` and is capped at `200`;
   `< 1` or non-integer is `400` on `limit`. Bad `cursor` is `400` on `cursor`.
2. `POST /v1/conversations` with `{ kind: "channel", name, description?, memberIds? }` -> `201 Conversation`
   Guests receive `403 permission_denied`. `name` is trimmed (`1..=80`, no control characters);
   `description` is at most `500` characters without control characters. `memberIds` defaults to
   `[]` (max `499`); duplicates and the caller's own id are ignored, and each other entry must be
   an active member of the caller's org (guests allowed), otherwise `400` on `/memberIds/<i>`.
   Header `Idempotency-Key` is optional: `1..=128` chars of `[A-Za-z0-9._-]`, not starting with `sys.`;
   a malformed key is `400` with field `Idempotency-Key`, alongside the other field errors. With a key,
   the same creator repeating it in the same org, with the same request, gets `201` with the first
   channel; nothing is written, no outbox event is sent and no notification is sent. The request is
   `name`, `description`, `isExternal` and `memberIds` as sent, deduplicated and sorted (UUIDs are
   compared in lowercase form), including the caller's own id if sent. So a retry that switches
   between `[bob]` and `[you, bob]` is `409`. Its sha256 is stored in `conversations.request_hash`.
   The same key with another request is `409 conflict` and writes nothing, as in route 8; a
   concurrent repeat is compared the same way. A replay checks the request first: a member who is no
   longer active makes it `400`, as message send does. A replay returns the channel as it is now,
   not a stored copy of the first response. If the caller has since left or the channel was
   dissolved, the replay is `404 not_found` and writes nothing. The header is ignored for `dm` and
   `ext_dm`.
3. `POST /v1/conversations` with `{ kind: "dm", userId }` -> `201` (new) or `200` (existing) `Conversation`
   `userId` missing, malformed, or equal to caller -> `400 /userId`; nil or non-member -> `404`.
   A guest caller may start a DM only with an active non-guest member of the same org who already
   shares a conversation with the guest; any other target is `404`.
4. `POST /v1/conversations` with `{ kind: "ext_dm", userId }` -> `201` (new) or `200` (existing) `Conversation`
   Guests receive `403 permission_denied` (checked before `userId`). Requires mutually accepted
   `contact_connections` rows between `(caller.orgId, caller.userId)` and `(peer.orgId, userId)`
   with both memberships active and non-guest; otherwise `404`.
5. `GET /v1/conversations/{id}` -> `200 Conversation` (`404` if unknown or not a member).
6. `GET /v1/conversations/{id}/members?limit&cursor` -> `200 { data: Member[], nextCursor }`
   Lists every roster row (deactivated included), sorted by `lower(displayName)` asc, `userId` asc.
   `limit` default `50`, max `200`. Cursor is bound to `id`; a foreign or malformed cursor is `400`
   on `cursor`.
7. `POST /v1/conversations/{id}/members` with `{ userIds }` -> `200 Conversation`
   Guests receive `403 permission_denied`; `dm` and `ext_dm` receive `409 conflict`. `userIds` must
   have `1..=100` active members of the caller's org (`400` on `/userIds` or `/userIds/<i>`).
   Existing members are ignored; newly added ids emit `conversation.members_added`.
8. `POST /v1/conversations/{id}/messages` with header `Idempotency-Key` and `{ body, attachmentIds? }` or `{ body, attachments? }` -> `201 Message`
   Both fields present (each not `null`) is `400 /attachments`. `attachments` is described in the W4-24 section.
   `Idempotency-Key` must be `1..=128` chars of `[A-Za-z0-9._-]`. Empty trimmed body with no
   attachments is `400 /body`. `attachmentIds` allows at most `10` distinct `ready` blobs in the
   caller's org on which the caller holds `viewer`. Same `Idempotency-Key` and identical
   `(storedBody, attachments)` (an `attachmentIds` list counts as attachments without media) replays
   the original `201 Message` without writing or emitting an
   event; same key with a different payload returns `409 conflict`. Sending in an `ext_dm` whose
   contact pair or either membership is no longer active returns `403 permission_denied` (history
   remains readable). Updates the sender's `last_read_seq = GREATEST(last_read_seq, seq)` and the
   conversation's `last_message_at`.
9. `GET /v1/conversations/{id}/messages?afterSeq=N|beforeSeq=N|cursor=C&limit` -> `200 { data: Message[], nextCursor }`
   `data` is always ascending by `seq`. At most one of `afterSeq` (`seq > N`), `beforeSeq`
   (`seq < N`), or `cursor` may be given (`400` otherwise). With none, returns the latest `limit`
   messages ascending. `limit` default `50`, max `100`. Cursor is bound to `id` and direction.
10. `PUT /v1/conversations/{id}/read` with `{ lastReadSeq }` -> `200 ReadState`
    `lastReadSeq` must be a JSON integer `>= 0` (floats, strings, `null`, negative, or missing ->
    `400 /lastReadSeq`). Stored as `GREATEST(current, LEAST(lastReadSeq, lastSeq))`. Emits
    `conversation.read` only when the stored value advances.
11. `GET /v1/conversations/{id}/attachments/{blobId}/download` -> `200 { blob, download }` (`Cache-Control: no-store`)
    Verifies conversation membership and that `blobId` is attached to a message in `id`, then
    presigns a download URL and audits `blob.download_issued` in the downloader's org without
    requiring a per-blob tuple. Returns `503 unavailable` with `Retry-After: 60` when S3 is not
    configured.

## WebSocket events

Events are persisted in `outbox_events` inside the write transaction and published after commit to
each eligible active member's `(org_id, user_id)` topic via the standard `event` frame
(`{ "type": "event", "event": { id, type, occurredAt, tenantId, data } }`):

- `message.created`: `data = { conversationId, message }` -> every active member with a direct
  `conversation:C#member` tuple (`tenantId` = that member's own `orgId`).
- `conversation.created`: `data = { conversation }` -> every active member with a direct tuple, with
  `conversation` rendered per recipient (`peer`, `lastReadSeq`, `unreadCount`).
- `conversation.members_added`: `data = { conversationId, userIds }` -> every active member with a
  direct tuple (including newly added members); `userIds` names only newly added members.
- `conversation.read`: `data = { conversationId, lastReadSeq }` -> the reader's own
  `(orgId, userId)` only.

## Client rule (`loadedSeq`)

Clients (W1-9) keep `loadedSeq` per conversation, initialized to `0` before messages are loaded and
updated only from loaded message pages or applied `message.created` events. Never seed `loadedSeq`
from `Conversation.lastSeq`.

- On `message.created`:
  - `seq <= loadedSeq`: duplicate, ignore.
  - `seq == loadedSeq + 1`: append to the message list and set `loadedSeq = seq`.
  - `seq > loadedSeq + 1`: gap detected; fetch `GET /v1/conversations/{id}/messages?afterSeq={loadedSeq}`
    following `nextCursor` until `nextCursor` is `null`, merging by `seq` and advancing `loadedSeq`.
- On `conversation.created` or an event naming an unknown `conversationId`: insert or fetch
  `GET /v1/conversations/{id}` and deduplicate the conversation list by `id`.
- Because sending a message moves a conversation to the front of `GET /v1/conversations`, always
  deduplicate paged conversation lists by `id` and update order/unread state from events.
- On `resync` or a fresh `ready` frame after reconnect: refetch `GET /v1/conversations`, and for each
  conversation whose messages are loaded with `Conversation.lastSeq > loadedSeq`, catch up via
  `afterSeq={loadedSeq}` until `nextCursor` is `null`.

## Seed data

`achilles-server seed-dev <path>` loads `apps/web/src/demo/fixtures/chat.json` (8 channels, 7 same-org DMs, 1 `ext_dm` between Alex Morgan and Sam Rivera, and their starter messages) in fixture order through `achilles-message` `*_with_id` methods.

- Preflight classifies each conversation and message as `Create`, `Skip` (matching id, kind, name, description, creator, members, and message sender/body), or `Conflict`, and refuses when a `dm` or `ext_dm` id is absent while its `dm_key` is already held by another conversation. Any conflict stops the seed before any write.
- Only for conversations created in the current run, each member's read cursor is written directly via `seed_set_last_read_seq` as `max(0, last_seq - unreadByUser[userId])` (missing key means `0` unread, no `GREATEST`, no outbox event).
- Outbox rows created by the seed are marked `published` via `seed_mark_outbox_published`, so a fresh seed leaves no pending chat events and a second run makes no writes.

## W2-1 additions (PR1)

### Shapes

- `Conversation.lastMessage`: `{ id, seq, senderId, senderDisplayName, body, attachmentCount, createdAt } | null`.
  The message at `lastSeq`. `body` is the stored body cut to its first 200 Unicode scalar values
  (no ellipsis; `""` for an attachment-only message). `null` when the conversation has no messages.
- `Member.lastReadSeq`: the member's read cursor. Every member of the conversation sees every other
  member's cursor (read receipts, REQUIREMENTS §4.3); it never leaves the roster.
- `conversation.read` data: `{ conversationId, lastReadSeq, unreadCount }`.

### Routes

12. `POST /v1/conversations/{id}/leave` -> `204`
    Malformed `{id}` is `400`; nil, unknown, or not a member is `404`; `dm` and `ext_dm` are `409
    conflict`. Guests may leave. In one transaction the caller's roster row and both possible
    `conversation:{id}#member` tuples (`user:` and `guest:`) are deleted and `conversation.member_left`
    is audited. The conversation and its messages stay; a member re-added later sees the history
    while the channel's `historyVisibleToNewMembers` is on, and only from the re-add while it is off (W2-13).
13. `DELETE /v1/blobs/{id}` -> `204`
    Cancels the caller's own `pending` upload. Unknown id or another org is `404`; the same org
    without the `owner` grant is `403 permission_denied`; a `ready` blob is `409 conflict`; an
    expired pending blob is still `204`. The row and its grants are deleted and `blob.cancelled` is
    audited in one transaction; the staging object is deleted best-effort after commit.

A send racing a leave either commits before the leave or returns `404`; it never posts after it.

### Events

- `conversation.left`: `{ conversationId, reason: "left" }` -> only the leaver's `(orgId, userId)`.
- `conversation.members_removed`: `{ conversationId, userIds }` -> every remaining active member.
- `conversation.member_updated`: `{ conversationId, userId, isActive }` -> every active member of each
  conversation the user belongs to, on admin deactivate and reactivate (one event per conversation).
  Account-level `users.status` changes emit nothing.
- `conversation.member_read`: `{ conversationId, userId, lastReadSeq }` -> every active member, the
  reader included, whenever a stored read cursor advances. Sending moves the sender's cursor without
  this event; clients apply `max(lastReadSeq, seq)` for the sender on `message.created`.

### Client rules

- On `conversation.read`: `unreadCount = max(event.unreadCount, local.lastSeq - event.lastReadSeq)`;
  the event's count can predate a send that committed in between.
- On `conversation.left`: drop the conversation and its caches; close it if it was open.
- A list refetch is a three-way merge of the snapshot taken when it started, the cache now and the
  answer: ids added meanwhile are kept, ids removed meanwhile stay removed, the rest follow the server.

## W2-1 additions (PR2): threads, reactions, pins

### Shapes

- `Message` gains:
  - `threadRootId: string | null`: the root this message replies to; `null` for a top-level message.
  - `replyCount: number` and `lastReplyAt: string | null`: the root's reply stats (`0` and `null` on a reply).
  - `reactions: [{ emoji, count, userIds }]`: ordered by each emoji's first reaction; `userIds` in
    reaction order, at most the first 50; `count` is exact. No field depends on the caller.
  - `pinnedAt: string | null`, `pinnedBy: string | null`: set together.
  - `rev: number`: starts at `0` and rises by one with every change to the reactions, the pin or the
    reply stats. `seq` never changes.
- `MessagePreview` (`Conversation.lastMessage`) gains `threadRootId: string | null`.
- `ReactionSet`: `{ messageId, reactions, rev }`.
- Reaction emoji come from a closed list of 60 strings (`crates/achilles-message/src/reactions.rs`,
  `apps/web/src/modules/chat/reactionSet.ts`), compared exactly with no Unicode normalization.

### Threads

A reply is a message whose `threadRootId` names a top-level message in the same conversation. It takes
the next conversation `seq`, counts toward `unreadCount`, can be `lastMessage`, and arrives through
route 9, `afterSeq` catch-up and `message.created` like any message. The `loadedSeq` rule is unchanged.

### Routes

Every route needs a session; writes pass the `Origin` guard. Checks run in this order, the same in
both doors: `{id}` malformed `400` -> not a member `404` -> `{messageId}` malformed `400` -> message
unknown or in another conversation `404` -> a guest pinning or unpinning `403 permission_denied` ->
a write in an `ext_dm` whose contact pair or either membership is inactive `403` -> `emoji` outside
the list `400` on `emoji` (a bad `%` sequence too) -> pinning a reply `409 conflict` -> a limit
`409 conflict`.

8. (changed) `POST /v1/conversations/{id}/messages` accepts `threadRootId`. Malformed, unknown, in
   another conversation, or itself a reply is `400` on `/threadRootId`, checked before the idempotency
   replay. With `threadRootId` the request hash covers `(body, attachments, threadRootId)` with the id
   in lower-case hyphenated form; without it the hash is unchanged. A replay returns the message's
   current state. In the reply's transaction the root's `replyCount` rises, `lastReplyAt` becomes the
   reply's `createdAt` and its `rev` rises.
14. `GET /v1/conversations/{id}/messages/{messageId}` -> `200 Message`.
15. `GET /v1/conversations/{id}/messages/{messageId}/replies?afterSeq=N|beforeSeq=N|cursor=C&limit`
    -> `200 { data: Message[], nextCursor }`: the root's replies, ascending by `seq`, with route 9's
    paging rules. A `messageId` that is a reply is `400` on `messageId`. The cursor is bound to the
    root; a route 9 cursor here, or this cursor on route 9, is `400` on `cursor`.
16. `PUT /v1/conversations/{id}/messages/{messageId}/reactions/{emoji}` -> `200 ReactionSet`.
    `emoji` is percent-encoded. Already reacted: `200`, nothing written. A 21st distinct emoji on
    one message is `409`. Replies can be reacted to.
17. `DELETE /v1/conversations/{id}/messages/{messageId}/reactions/{emoji}` -> `200 ReactionSet`. Not
    reacted: `200`, nothing written.
18. `PUT /v1/conversations/{id}/messages/{messageId}/pin` -> `200 Message`. Already pinned: `200`,
    nothing written. The 101st pin in a conversation is `409`. Audits `message.pinned` in the
    caller's org.
19. `DELETE /v1/conversations/{id}/messages/{messageId}/pin` -> `200 Message`. Not pinned: `200`,
    nothing written. Audits `message.unpinned` in the caller's org.
20. `GET /v1/conversations/{id}/pins?limit&cursor` -> `200 { data: Message[], nextCursor }`, by
    `pinnedAt` desc then `id` desc. `limit` default `50`, max `100` (a larger value is lowered to `100`); the cursor is bound to `{id}`.

Reaction and pin writes re-check the caller's roster row inside their transaction, so a write racing
a leave either commits first or returns `404`. Writes take rows in one order: the conversation's
counter row, the message row (the root for a reply), the caller's roster row, the conversation.

### Events

- `message.updated`: `{ conversationId, message }` -> every active member with a direct tuple: the
  root after a reply, the message after a reaction change, a pin or an unpin. Never on a no-op.
- `message.replied`: `{ conversationId, messageId, senderId, recipientId, preview, threadRootId }`,
  one row per recipient with a target: the root's author and earlier repliers, minus the sender,
  limited to active members with a direct tuple at write time.
- `message.reacted`: `{ conversationId, messageId, senderId, recipientId, preview, emoji }`, one row
  to the message's author when a reaction row is inserted; none for a self-reaction, a replay, or an
  author who is no longer an active member.
- `preview` is the trimmed body cut to its first 140 Unicode scalar values, `null` when empty.
  `senderId` is the replier or the reactor.

### Client rules

- Apply `message.updated` only when `message.rev` is greater than the cached copy's; every merge of
  pages and events keeps the copy with the higher `rev`. An event for a message older than the
  loaded window is ignored; the page that later loads it carries its current state.
- The main timeline hides replies; they still advance `loadedSeq`. Group bubbles after hiding them.
- On `ready` or `resync`, refetch the open conversation's newest page, the open thread and the open
  pin list, and mark every other loaded conversation for reload. Reactions, pins and reply stats never
  arrive through `afterSeq`.

## W2-1 additions (PR3a): mentions, Urgent/Buzz with receipts, `system` rules

### Shapes

- `Message` gains:
  - `kind: "text" | "system" | "card"`. Clients send only `text`. The server writes `system` and
    `card` (PR3b).
  - `mentionUserIds: string[]`: the mentioned members. They keep request order, with the sender
    removed, limited to active members with a direct tuple at send time. At most 50, no repeats.
  - `hasMentionAll: boolean`.
  - `buzzedAt: string | null`: the time of the latest buzz on the message. Each buzz raises `rev`.
  - No field depends on the caller.
- `MessagePreview` gains `kind`.
- `Buzz`: `{ id, conversationId, messageId, senderId, isAll, createdAt, recipients: [{ userId, isRead,
  acknowledgedAt }] }`.
  - Recipients are sorted by `userId`.
  - `isRead` is `true` when the recipient's roster `lastReadSeq` reaches the message's `seq`. It is
    `false` when the recipient has no roster row.
- `PendingBuzz`: `{ buzzId, conversationId, messageId, senderId, preview, createdAt }`.
- `BuzzAck`: `{ messageId, acknowledgedAt }`.

### Mentions

8. (changed) `POST /v1/conversations/{id}/messages` accepts `mentionUserIds?: string[]` (at most 50)
   and `hasMentionAll?: boolean`.
   - These answers are `400`:
     - a wrong JSON type, on `/mentionUserIds` or `/hasMentionAll`;
     - more than 50 entries, on `/mentionUserIds`;
     - an entry that is not a UUID, on `/mentionUserIds/<i>`;
     - a repeated id, on `/mentionUserIds/<i>` with code `duplicate` (W2-15).
     They join the request's other field errors in one `400`, and tests compare the set of fields.
   - A guest sending `hasMentionAll: true` gets `403 permission_denied`. Only the JSON value `true`
     triggers it. The check runs after the body parses and before field validation.
   - The server stores the requested ids in request order, with the sender's own id removed,
     intersected with the active direct members read inside the send transaction. A non-member is
     dropped, never `400`.
   - The request hash gains a mentions part only when `mentionUserIds` is non-empty or
     `hasMentionAll` is `true` (see "Idempotency normalization"). Otherwise the hash is unchanged.

### Urgent / Buzz

Only the author of a message can buzz it. Recipients see an urgent signal and acknowledge it. The
author sees who has read the message and who has acknowledged. A message may be buzzed at most 5
times.

21. `POST /v1/conversations/{id}/messages/{messageId}/buzzes` with `Idempotency-Key` and
    `{ recipientIds?: string[], isAll?: boolean }` -> `201 Buzz`.
    - The server checks in this order:
      1. `{id}` malformed: `400`.
      2. Not a member: `404`.
      3. `{messageId}` malformed: `400`.
      4. Message unknown, or in another conversation: `404`.
      5. The caller is a guest: `403`.
      6. An `ext_dm` whose contact pair or either membership is inactive: `403`.
      7. The caller is not the message's sender: `403`.
      8. A `system` message: `409`.
      9. Body and key: `400`. The body holds exactly one of `recipientIds` (1 to 499 UUIDs) or
         `isAll: true`. A duplicate id is `400` on `/recipientIds/<i>`. `Idempotency-Key` follows
         route 8.
      10. Replay: the same key and hash return `201` with the buzz's current state and no event.
          Another hash is `409`.
      11. A recipient who is not an active direct member, or who is the sender: `400` on
          `/recipientIds/<i>`.
      12. `isAll` with nobody to buzz, or more than 499 recipients: `409`.
      13. A sixth buzz on the message: `409`.
    - On success it writes one recipient row per recipient, sets `buzzedAt` and raises `rev`.
22. `GET /v1/conversations/{id}/messages/{messageId}/buzzes` ->
    `200 { data: Buzz[], nextCursor: null }`, ascending by `id`.
    - The message's sender reads every buzz on the message. A recipient reads only the buzzes that
      name them, each with every recipient row the next rule lets it list. Any other member gets
      `404` on the message.
    - A buzz lists only recipient rows newer than the recipient's current roster row.
23. `PUT /v1/conversations/{id}/messages/{messageId}/buzzes/ack` -> `200 BuzzAck`.
    - The server checks in this order:
      1. `{id}` malformed: `400`.
      2. Not a member: `404`.
      3. `{messageId}` malformed: `400`.
      4. Message unknown: `404`.
      5. The caller has no recipient row on this message: `404`.
    - It sets `acknowledgedAt` on every pending row of the caller on this message.
    - With nothing pending, it returns `200` with the latest `acknowledgedAt` and writes nothing.
      No event follows.
    - Guests may acknowledge. So may a member of an `ext_dm` whose contact pair is inactive.
    - Acknowledging does not change `rev`.
24. `GET /v1/buzzes?limit&cursor` -> `200 { data: PendingBuzz[], nextCursor }`, newest first.
    - It lists the caller's unacknowledged recipient rows.
    - Only conversations where the caller holds a direct tuple and a roster row older than the
      recipient row count.
    - `limit` defaults to `50`. Its maximum is `100`, and a larger value is lowered to `100`. The
      cursor is opaque.

### `system` messages

Only the server writes them. On a `system` message:
- a reaction or a pin is `409 conflict`, checked where "pinning a reply" is checked;
- a reply naming it as `threadRootId` is `400` on `/threadRootId`;
- a buzz is `409` for its actor and `403` for everyone else, following route 21's order.

Database CHECKs back these rules. A `system` or `card` message cannot be a reply. A `system`
message cannot be buzzed and carries no mentions.

### Idempotency normalization (both doors)

- Ids are compared in lower-case hyphenated form.
- Route 8: the hash input is `(body, attachments)`. `attachmentIds: [id]` and `attachments: [{ blobId: id }]`
  hash the same.
  - It adds `threadRootId` when one is set (PR2).
  - It adds `(mentionUserIds, hasMentionAll)` when mentions are present. Here `mentionUserIds` is
    sorted, and keeps the sender's id and non-member ids. A repeated id never reaches the hash,
    because it is `400` (W2-15). The hash covers the request, not the stored set.
  - It appends one last part, `["media", [[blobId, durationMs or null, waveform or null], ...]]`, in
    request order, when an attachment carries `durationMs` or `waveform` (W4-24). Without media the
    hash is the one above, unchanged.
- Route 21: the hash input is `(isAll, recipientIds sorted)`.
- Routes 8 and 21 keep separate key spaces. A key starting with `sys.` is `400` on
  `Idempotency-Key` on both routes.

### Events

- `message.mentioned`: `{ conversationId, messageId, senderId, recipientId, preview }`.
  - The send transaction writes one row per recipient, each with a target.
  - The recipients are the stored `mentionUserIds`. With `hasMentionAll` they are every active
    direct member. The sender is never one.
  - A reply that mentions the root's author writes both `message.replied` and `message.mentioned`.
- `message.buzzed`: `{ conversationId, messageId, senderId, buzzId, recipientId, preview }`. The
  buzz transaction writes one row per recipient, each with a target.
- `message.buzz_acknowledged`: `{ conversationId, messageId, buzzId, userId, acknowledgedAt }`. Each
  acknowledged buzz writes one row to its sender, when the sender is still an active direct member,
  and one row to the acknowledger.
- `message.updated` follows every buzz. `preview` follows the PR2 rule.

### Rules for targeted rows

- The tenant of a targeted outbox row is its `target_org_id`. `org_id` keeps its existing meaning.
- Every path that removes a roster row (leave, W2-9's member removal, and PR3b's remove) takes the
  conversation's counter row `FOR UPDATE` first. So a targeted row written by a send or a buzz never
  names someone whose leave or removal committed before it.
- A consumer (W2-2) still re-checks that the target is an active direct member when it consumes the
  row. That covers deactivation.
- The lock order becomes: counter row, message row, the caller's roster row, the conversation, then
  buzz recipient rows.
- Acknowledging takes the caller's roster row `FOR SHARE`, then its recipient rows. It never locks the
  message row.

### Client rules

- The composer records the ids picked from the `@` list. Before sending, it drops an id whose
  `@Display Name` is no longer in the text. A retry sends the same mentions.
- `MessageText` marks `@Display Name` only for ids in `mentionUserIds`. It marks `@all`
  when `hasMentionAll` is `true`.
  - A mention is bold coloured text, with no background. A mention of you or `@all` is orange;
    any other mention uses the link blue.
- Pending buzzes load once per session from route 24.
  - They follow `message.buzzed` and `message.buzz_acknowledged` for the viewer.
  - `ready` and `resync` reload them.
- Receipts (route 22) load when the receipt popover opens, never for each rendered message.

## W2-9 additions: group roles

### Shapes

- `Member` gains `role`: `"owner" | "admin" | "member"`, required. A channel has at most one `owner`.
  Every dm and ext_dm member is `member`. `ConversationResponse` does not change; clients read the
  caller's role from the member list.
- Roles live on the roster row (`conversation_members.role`). Permission tuples do not carry the role,
  so a role change writes no tuple.

### Rules

- Creating a channel makes the creator `owner`. Everyone else starts as `member`.
- Eligible (may hold owner or admin): the roster row's org is the channel's org, the member's org role
  is not `guest`, the org membership is not deactivated, and `users.status = 'active'`.
- Joined order: `conversation_members.created_at ASC, id ASC`.
- Role writes, removals, leaves and the deactivation hand-over lock the channel's roster rows in
  `id` order, then read and write. The owner rule holds in SQL through a partial unique index: a
  handover demotes the old owner before it promotes the new one.
- A route that promotes a named member (role change, transfer, leave with `transferTo`) locks that
  member's `org_members` and `users` rows `FOR SHARE` before it locks the roster, the same order as an
  admin deactivation (membership row first, roster in its hand-over). A deactivation of that member
  either commits first and is seen, or waits and then hands the channel over itself.
- The deactivation hand-over re-reads the roster under the lock and skips a channel the user no
  longer owns. It picks the successor only among members whose `org_members` and `users` rows it can
  lock `FOR SHARE SKIP LOCKED`, then reads their eligibility again: a member whose row another
  transaction holds, such as a deactivation in flight, is passed over instead of waited for.

### Check order

Every route below checks in this order. Step 2 runs before step 3 on purpose: a body shape error
reveals nothing about the conversation, and the existing `/members` POST keeps its own order.

1. Path ids are UUIDs: `400 invalid_request`.
2. The JSON body has the right shape and value: `400 invalid_request` on `/role`, `/userId` or
   `/transferTo`.
3. The caller is a member (tuple and roster row): `404 not_found`. Another org's caller gets 404 too.
4. The conversation is a channel: `409 conflict` for dm and ext_dm.
5. The caller's role allows the action: `403 permission_denied`.
6. The target is on this conversation's roster: `404 not_found`.
7. The target rules: `409 conflict`, or `403` where a rule below says so.

### Routes

- `DELETE /v1/conversations/{id}/members/{userId}` -> `204`, empty body.
  Step 5: owner or admin (a guest or member gets `403`). Step 7: removing yourself is `409` (use
  leave). An admin cannot remove an owner or another admin (`403`). The owner can remove anyone else.
- `PATCH /v1/conversations/{id}/members/{userId}` with `{ "role": "admin" | "member" }` -> `200 Member`.
  Step 2: `owner` or any other value is `400` on `/role`. Step 5: only the owner (`403`), not even
  the owner's own role. Step 7: the target is the caller (`409`); promoting to `admin` a target that is
  not eligible (`409`); demoting to `member` is always allowed. An unchanged role answers `200` with no
  audit and no event.
- `POST /v1/conversations/{id}/transfer-ownership` with `{ "userId" }` -> `204`.
  Step 5: only the owner (`403`); org owners and admins get no bypass. Step 7: the target is the caller
  or not eligible (`409`). The caller becomes `admin`, the target becomes `owner`, in one transaction.
- `POST /v1/conversations/{id}/leave` with an optional `{ "transferTo" }` -> `204`. An empty body is
  the old behaviour.
  Step 2: `transferTo` must be a UUID, else `400` on `/transferTo`. Non-owner with `transferTo`:
  `403`. Owner without `transferTo` while another roster member is eligible: `409
  owner_transfer_required`. Owner with `transferTo`: not on the roster `404`; the owner itself or an
  ineligible member `409`. Otherwise the leave is unchanged, plus the handover in the same transaction.
  An owner who leaves with no eligible member left leaves the channel without an owner.
  Guests may always leave.

### Deactivation

When an org membership is deactivated, the admin's transaction also runs, for each channel the user
owns: the user drops to `member`, then the successor takes over. The successor is the first eligible
admin in joined order, else the first eligible member of any role in joined order, never the
deactivated user. With no successor, the channel has no owner and no event is sent. Reactivation
changes no role. The existing `conversation.member_updated` events still fire on both.

### Events

- `conversation.member_role_changed`: `{ conversationId, userId, role }` -> every active member with a
  direct tuple.
- `conversation.owner_transferred`: `{ conversationId, fromUserId, toUserId, reason }` -> every active
  member with a direct tuple. `reason` is `manual` (transfer), `left` (owner leave) or `deactivated`.
- `conversation.left`: `reason` is `"removed"` when an admin or owner removes the member, `"left"` as
  before. It goes only to the departed user's `(orgId, userId)`.
- `conversation.members_removed`: `{ conversationId, userIds }`, as before, for removals and leaves.

### Audit

- `conversation.member_removed`: metadata `{ conversationId, userId, removedBy }`.
- `conversation.role_changed`: metadata `{ conversationId, userId, from, to }`.
- `conversation.owner_transferred`: metadata `{ conversationId, fromUserId, toUserId, reason }`. The
  actor is the caller, or the system actor for a deactivation.

### Migration

`migrations/20261205150000_chat_group_roles.sql` adds the column, the constraint, the unique owner
index and the backfill. The backfill makes the creator the owner while the creator is eligible,
otherwise the first eligible member in joined order. A channel with no eligible member stays without
an owner.

## W2-10 additions: archive

A channel can be archived. While it is archived it is read-only: every write to its content is refused
with `409 conversation_archived` until it is unarchived. Reads, read state, buzz acknowledgements,
leaving, removing members, role changes and ownership transfer stay allowed, because they are
governance, not content.

### Shapes

- `Conversation` gains `archivedAt: string | null` and `archivedBy: string | null`, set together. `archivedBy`
  is `null` when the system archived the group (the last member left) and the group was not archived by hand.
- Orphaned is not stored. A channel is orphaned when its roster has no eligible member (the rule of
  "W2-9 additions", "Rules"). Unarchive refuses an orphaned channel; deactivation and reactivation write
  nothing for it.

### Routes

25. `POST /v1/conversations/{id}/archive` -> `204`, empty body.
26. `POST /v1/conversations/{id}/unarchive` -> `204`, empty body.
    Both take an empty body or `{}`. Any key is `400 invalid_request`.

Check order, both routes:

1. `{id}` is not a UUID: `400 invalid_request`. The nil UUID is `404`.
2. The body is not empty and is not `{}`: `400 invalid_request`.
3. Access: the caller is a member (member tuple and roster row), or an org admin (org role `owner` or
   `admin`) of the channel's own org. Anyone else, including an org admin of another org and an org admin
   against a `dm` or `ext_dm` they are not in, is `404 not_found`. Only this step lets a non-member through,
   and only for channels of the caller's own org.
4. The conversation is a `dm` or `ext_dm`: `409 conflict`.
5. Role: the caller is the channel's owner or admin, or an org admin. A member or guest member is `403
   permission_denied`.
6. No change needed (archive of an archived group, unarchive of an active one): `204`, with no row write,
   no audit and no event.
7. Unarchive only: no eligible member is on the roster: `409 conflict`. Recovery is W2-11's restore and
   assign-owner.

Archive and unarchive write the conversation row, one audit and one event in one transaction.

### Refused and allowed writes

Refused with `409 conversation_archived` while the group is archived: `POST .../messages` (replies and
attachments included, guests included), `PUT` and `DELETE` of reactions, `PUT` and `DELETE` of a pin,
buzz (`POST .../buzzes`), and `POST .../members`. A refusal comes after the checks listed here, in this
order: `400`, `404`, the buzz checks of "Urgent / Buzz" steps 5 to 8 (guest, ext_dm, sender, system), the
idempotency replay, then `conversation_archived`, then everything else. So a would-be no-op (pin an
already pinned message, react with an emoji already present) and a reaction on a `system` message are
still `409 conversation_archived`. A send or buzz that replays an earlier request with the same
`Idempotency-Key` and body still returns its original result, because the replay check comes first.

Allowed: every `GET`, `PUT .../read`, `PUT .../buzzes/ack`, leave (with or without `transferTo`), remove
member, `PATCH` role, transfer ownership, archive and unarchive.

### Auto-archive

When the last roster row of a channel is deleted by a leave, the leave transaction archives the group if
it is not archived: `archivedAt` is set, `archivedBy` is `null`, and the audit `conversation.archived` is
written with the system actor and metadata `{ conversationId, reason: "last_member_left", userId }`. No
event is sent, because nobody is left to receive it. A group archived by hand keeps its `archivedBy`.

### Events

Sent to every active member with a direct tuple, as the other conversation events are:

- `conversation.archived`: `{ conversationId, archivedAt, archivedBy }`.
- `conversation.unarchived`: `{ conversationId, unarchivedBy }`.

Auto-archive sends no event.

### Audit

- `conversation.archived` and `conversation.unarchived` in the caller's org: metadata `{ conversationId, reason: "manual" }`, actor the caller.
- `conversation.archived` for auto-archive: in the conversation's org, actor the system, metadata as above.

### Lock rules for archive

- Archive and unarchive take the counter row `FOR UPDATE`, then the whole roster `FOR UPDATE` in `id`
  order, then read the caller's roster row and the archive state, then update the conversation row.
- Unarchive reads eligibility with a plain read that takes no lock. It never takes `lock_member_status`
  or the lockable-member lock: the deactivation hook takes `org_members` before the roster, so locking
  member status after the roster would deadlock with it. A deactivation that commits after the unarchive
  is the same as one that comes later.
- Every refused writer reads `archived_at` with `SELECT ... FROM conversations WHERE id = $1 FOR SHARE`
  after the counter, message or roster lock it already holds. The helper is `ensure_writable`, which also answers `404` for a dissolved group. Send,
  pin, unpin and buzz hold the counter row; reactions hold their roster row `FOR SHARE`, which the roster
  lock of archive waits for.
- Add members takes the counter row `FOR UPDATE` first (W2-13, so the newcomer's history cut is read
  under the same lock as every send), then locks the caller's roster row `FOR SHARE` (a missing row is
  `404`), then calls the helper, then inserts. Without the roster lock, a member could add someone while the last other member's
  leave auto-archives the group.
- Invariant: every writer of the `conversations` row takes the counter row first. That is send's
  `last_message_at`, archive, unarchive, the leave's auto-archive, and W2-11's dissolve and restore.
  Send updates its roster row and then the conversation after the helper's read, which is safe only
  because of this invariant. Add members takes the counter row, the caller's roster row, then the
  conversation row `FOR SHARE`.

### Client rules

- An archived group still lists in `GET /v1/conversations`; clients read `archivedAt` from it.
- On `conversation.archived` or `conversation.unarchived`, update `archivedAt` and `archivedBy` in the
  conversation list and the open room. A `409 conversation_archived` answer means the local state is
  stale: refetch the conversation.

## W2-1 additions (PR3b): external groups, cards, `system` producers

### External groups

An external group is a `channel` with `conversations.is_external = true`. The creator's org is the
host: `conversations.org_id` is the host org, and the host owns the group. Each member's roster row
and `permission_tuples` row live in that member's own org, as in `ext_dm`. The flag is set at
creation and never changes.

### Shapes

- `Conversation` gains:
  - `isExternal: boolean`: `true` for `ext_dm` and for an external group.
  - `createdBy: string`: the creator's user id. It records who created the group and grants no
    permission; what the creator may do comes from their group role (W2-9).
  - `hasExternalGuests` is also `true` for an external group with a roster row in an org other than
    the host. `ext_dm` keeps `false`.
- `Message` gains two fields. Neither depends on the caller.
  - `card: CardView | null`: set only when `kind` is `card`.
  - `system: { type, actorId, userIds } | null`: set only when `kind` is `system`. `type` is
    `members_added`, `member_removed` or `member_left`.
- `CardView`: `{ cardType, title, text, status, fields, actions }`.
  - `title` is 1 to 200 characters. `text` is `null` or at most 2,000. `status` is `null` or at most 40.
  - `fields`: at most 20 `{ label, value }`, label at most 80 and value at most 200 characters.
  - `actions`: at most 12 `{ id, label, style, value, isDisabled, allowedUserIds, selectedUserIds }`.
    `style` is `primary`, `default` or `danger`. `value` is an object or `null`.
    `allowedUserIds` is `null` (anyone may try) or a list, which is a hint for the UI only.
    `selectedUserIds` lists at most 50 users, so the UI can mark "your choice".
  - The view is the same for every viewer. The card's handler decides who may act.
- For a `card`, `body` is the view's `title`. For a `system` message, `body` is its sentence.

### Routes

The route numbers 25 to 27 below are this section's own. W2-10 numbers its archive routes 25 and 26
separately; here 25 is member removal, 26 card creation and 27 a card action.

2. (changed) `POST /v1/conversations` with `{ kind: "channel", name, description?, memberIds?,
   isExternal? }` -> `201 Conversation`.
   - `isExternal` must be a JSON boolean, otherwise `400` on `/isExternal`. `null` counts as absent
     (`false`), like the route's other optional fields.
   - With `isExternal: true`, each entry of `memberIds` is resolved in this order:
     1. An active non-guest member of the caller's org joins in the caller's org.
     2. Otherwise, a mutually accepted external contact of the caller, with both memberships
        active and non-guest, joins in the contact's org.
     3. Anything else, a guest of the caller's org included, is `400` on `/memberIds/<i>`.
   - Without `isExternal`, or with `false`, route 2 is unchanged.
7. (changed) `POST /v1/conversations/{id}/members` in an external group.
   - Any non-guest member may add, whichever org they joined in.
   - Each entry of `userIds` is resolved in this order:
     1. An active non-guest member of the caller's org joins in the caller's org.
     2. Otherwise, the caller's accepted contact joins in the contact's org, but only when the
        caller's roster row is in the host org, or the contact's org already has a roster row in the
        group.
     3. Anything else, a guest included, is `400` on `/userIds/<i>`.
   - Internal channels are unchanged.
   - When at least one user is added, the same transaction writes one `members_added` system message
     naming only the users actually inserted.
   - An archived group refuses the add with `409 conversation_archived` (W2-10), after the `400`s and
     the caller's `404`, as on an internal channel.
12. (changed) `POST /v1/conversations/{id}/leave` in an external group also writes a `member_left`
    system message in the same transaction, after the roster row and tuples are deleted and before
    the W2-9 owner hand-over, if any. A hand-over writes no system message; it is announced only by
    `conversation.owner_transferred`. Role changes and transfers write none either.
25. `DELETE /v1/conversations/{id}/members/{userId}` -> `204` is the W2-9 route, which works on
    every channel. An external group is a channel, so the W2-9 roles apply to it unchanged: the
    creator starts as `owner`, and only host-org members can be owner or admin, so members who
    joined in another org are always `member`. External groups add:
    - Step 5 also passes for a caller whose session role is `owner` or `admin` in a guest org (the
      session org is not the host org, and the caller's roster row is in that org).
    - Step 7 lets such a caller remove only a member who joined in the caller's session org. A role
      the caller holds in another org never counts, and host-org admins get no bypass.
    - The same transaction writes a `member_removed` system message after the tuples, then the audit
      row and the events, as for any channel. The audit metadata is W2-9's
      `{ conversationId, userId, removedBy }`.
26. `POST /v1/conversations/{id}/cards` with `Idempotency-Key` and `{ cardType, input }` ->
    `201 Message`.
    - The server checks in this order:
      1. `{id}` malformed: `400`.
      2. Not a member: `404`.
      3. The caller is a guest: `403`.
      4. An `ext_dm` whose contact pair or either membership is inactive: `403`.
      5. Body, key and type: `400`. These are reported together: the JSON shape, the
         `Idempotency-Key` (as route 8), and a `cardType` that is unknown or that clients may not
         create (on `/cardType`).
      6. The handler rejects `input`: `400` on `/input/...`.
      7. Replay: the same key and hash return `201` with the message's current state and no event.
         Another hash is `409`.
      8. The group is archived (W2-10): `409 conversation_archived`. A replay above still answers.
    - Routes 8 and 26 share one key space per conversation and sender.
    - The hash input is `("card", cardType, the handler's normalized input)`, with object keys sorted.
27. `POST /v1/conversations/{id}/messages/{messageId}/card-actions` with `{ actionId, value? }` ->
    `200 Message`.
    - The server checks in this order:
      1. `{id}` malformed: `400`.
      2. Not a member: `404`.
      3. `{messageId}` malformed: `400`.
      4. Message unknown, or in another conversation: `404`.
      5. An `ext_dm` whose contact pair or either membership is inactive: `403`.
      6. Not a `card`: `409`.
      7. Body: `400`.
      8. `actionId` not among the actions of the card's current view, read under the message lock:
         `400` on `/actionId`.
      9. No handler for the card's type: `409`.
      10. The group is archived (W2-10): `409 conversation_archived`, before the handler runs.
      11. The handler refuses: `403` (not allowed), `400` on `/value...` (bad value), or `409` (wrong
          state, for example a closed poll).
    - When the action changes nothing, the answer is `200` with the current message. Nothing is
      written and no event follows.
    - When it changes the card, `rev` rises by one and `message.updated` follows.

### `chat.poll`

The built-in card type. Clients may create it.
- `input`: `{ question, options }`. `question` is 1 to 200 characters after trimming. `options` has
  2 to 10 entries, each 1 to 80 characters after trimming, with no two equal.
- The view's title is the question. Option `i` (from 0, in input order) has the id `o<i>`, one field
  `{ label: <option>, value: "<vote count>" }` and one action `{ id: "vote", label: <option>,
  value: { optionId: "o<i>" } }` whose `selectedUserIds` lists its first 50 voters by user id. The
  vote actions share the id `vote`; `value.optionId` tells them apart. A last action
  `{ id: "close", label: "Close poll", style: "danger" }` lists only the author in `allowedUserIds`.
- `vote`: any member may vote, guests included.
  - The same option again changes nothing.
  - Another option moves the vote.
  - An unknown option is `400` on `/value/optionId`.
  - After close, a vote is `409`.
- `close`: only the author, otherwise `403`. Closing a closed poll changes nothing. After close
  every action is disabled and `status` is `"Closed"`.
- Votes live in `chat_poll_votes`, one row per voter.

### `docs.document`

Posted by the server when a member creates a document from the chat (doc-comments.md "Documents
created from a chat"). Clients may not create it through route 26.
- `input`: `{ assetId, title, creatorName }`.
- The view's title is the document title, cut to 199 characters and "…" when it is longer than 200.
  The text says who created it and that members of the chat in the same organization can edit it.
- One action `{ id: "open", value: { assetId } }`. The client opens the document; the action changes
  nothing. A person without access gets `404` there.

### `system` messages (producers)

- Written only in external groups: `members_added` (route 7), `member_removed` (route 25) and
  `member_left` (route 12). The roster change comes first, and the message names only the users it
  actually changed. `actorId` is the user who acted; for `member_left` it is the leaver, and
  `userIds` is `[leaver]`.
- `body` is built the same way in both doors: the actor's display name, the verb, then up to three
  target display names sorted by lower-case display name and then user id, then "and N others"
  ("and 1 other" when one is left). Names are joined as "A", "A and B", or "A, B and C"; with more
  than three targets the rest is appended to the list: "A, B, C and 1 other", "A, B, C and 2 others".
  For example "Alex Morgan added Sam Rivera and Kim Lee.", "Alex Morgan removed Sam Rivera.",
  "Sam Rivera left."
- A `system` message takes a `seq`, counts in `unreadCount` for everyone but its actor, can be
  `lastMessage`, and arrives as `message.created`. The actor's read cursor moves to it when the
  actor is still a member.
- Its key is `sys.` followed by the message id, which clients cannot send.

### Lock order

PR3b adds these writes to the PR3a order (counter row, message row, the caller's roster row, the
conversation, buzz recipient rows), then a card handler's own rows:
- Add to an external group: counter row, the caller's roster row (`FOR SHARE`), the conversation
  (`FOR SHARE`, the W2-10 archive check), roster inserts, the system message, the adder's cursor,
  the conversation.
- Remove (route 25): counter row, every roster row of the channel in `id` order (W2-9), then the
  checks, the target's roster row and tuples, the system message, the remover's cursor, the
  conversation.
- Leave an external group: counter row, a named successor's membership rows, every roster row in
  `id` order (W2-9), then the leaver's roster row and tuples, the system message, the conversation,
  and the hand-over.
- Card action: message row, the caller's roster row, the handler's own rows, then the message
  update.

### Client rules

- A bubble animates in only when its message arrives live: the viewer's own send, or a
  `message.created` from the socket. History on first load, pagination and a conversation switch do
  not animate. The pending bubble and the sent message share one animation, so the switch from
  pending to sent does not replay it. Reduced motion turns it off.
- The header shows "External" for an external group, "External Contact" for an `ext_dm`, and
  "External Guest" for a channel with a guest.
- An external group uses the W2-9 Details panel. Members from the other side carry an "External"
  tag. A viewer whose session role is `owner` or `admin` in a guest org also gets "Remove from group"
  on the members of their own org.

## W2-11 additions: dissolve and admin Chats

A channel can be dissolved. Dissolving is a soft delete at the conversation level: its roster and tuples go, and
the conversation row is marked. Messages, threads, pins, reactions, attachments and buzz rows stay as they are, and
nobody can read them because every chat read goes through the roster. A restore brings the group back as it was.
The ticket says "soft-deleting its messages"; this is the group-level reading. A dissolve writes the roster
rows, their tuples and one conversation row, never one row per message. W8-3's (was W6-3) purge hard-deletes groups whose `dissolved_at` is older than its
retention period, and keys on `dissolved_at`.

### Shapes

- `conversations.dissolved_at` and `dissolved_by` are set together (migration `20261208090000_chat_dissolve.sql`).
  A dissolved channel is always archived too, so every writer that checks the archive refuses it as well.
- `Conversation` does not change. Former members cannot see a dissolved group at all, so only the admin list
  reads these fields.
- Orphaned is still computed, never stored. A dissolved group has no roster, so it is also orphaned.

### Routes

27. `POST /v1/conversations/{id}/dissolve` -> `204`, empty body. Takes an empty body or `{}`.
28. `GET /v1/admin/conversations?state=orphaned|archived|dissolved&limit&cursor` -> `200 { "data", "nextCursor" }`.
29. `POST /v1/admin/conversations/{id}/restore` -> `204`, empty body. Takes an empty body or `{}`.
30. `POST /v1/admin/conversations/{id}/assign-owner` with `{ "userId" }` -> `204`, empty body.

Check order, dissolve:

1. `{id}` is not a UUID: `400 invalid_request`. The nil UUID is `404`.
2. The body is not empty and is not `{}`: `400 invalid_request`.
3. Access: the caller is a member (member tuple and roster row), or an org admin of the channel's own org. Anyone
   else is `404 not_found`, including an org admin against a DM they are not in.
4. The conversation is a `dm` or `ext_dm`: `409 conflict`.
5. Under the counter lock: dissolved already, or the caller is no longer on the roster and is not an org admin:
   `404 not_found`. The caller is not the channel owner and not an org admin (channel admins, members and guests):
   `403 permission_denied`.

Dissolve is allowed on an archived group. An org admin who is not a member may dissolve, and the owner may too.

Check order, restore and assign-owner: `400` for the path and body (`400` before the role, as on
`/v1/admin/users`), then `403` unless the caller is an org `owner` or `admin`, then `404` unless the channel is a
channel of the caller's own org. A DM, another org's channel and an unknown id all answer `404`.

Restore, under the counter lock: a channel that is not dissolved is a `204` no-op with no audit and no event. A
dissolved channel comes back archived with no members, so it is also orphaned, and nobody becomes a member.

Assign-owner, after the counter lock and the target's membership lock, in this order:

1. The channel is dissolved: `409 conflict`.
2. The target has no membership in the channel's org: `404 not_found`.
3. The target already owns the channel: `204`, no write, no audit, no event.
4. The channel has an eligible owner (the owner is not a guest, not deactivated, and active): `409 conflict`.
5. The target is a guest, deactivated, or not `active`, or its roster row is in a guest org (a user in both orgs who
   joined an external group from there): `409 conflict`.

The previous owner, if any, becomes a member first, because the owner index allows one owner at a time. A target
already on the roster becomes owner. A target not on the roster joins as owner with `last_read_seq` set to the
counter's `last_seq`, so the new owner starts with nothing unread.

Admin list. `state` is required. `limit` defaults to 50, is capped at 200, and a negative value is `400`. A
cursor is bound to its state: a cursor from another state, or one that does not parse, is `400`. Rows are the
channels of the caller's org only, never DMs, and each state's newest-first order uses the state's time and `id`
as the tie-break:

- `orphaned`: live channels with no eligible member, by `createdAt`.
- `archived`: archived channels that are not dissolved, by `archivedAt`.
- `dissolved`: dissolved channels, by `dissolvedAt`.

A row has exactly these keys: `id`, `name`, `state`, `memberCount`, `ownerId`, `isOrphaned`, `createdBy`,
`createdAt`, `archivedAt`, `archivedBy`, `dissolvedAt`, `dissolvedBy`. It never carries a message body, a preview or
a description. `state` is the filter the row was fetched under. `memberCount` is the current roster count, zero
once dissolved. `ownerId` is the roster's owner, eligible or not. The eligible-member rule is one SQL fragment
(`eligible_member_exists_sql`) that both the unarchive check and this list's orphaned filter use. The list is a read
and is not audited, as `/v1/admin/users` is not.

### What a dissolve leaves readable, and why

- Every chat route answers `404` for former members and for org admins alike. The archive and unarchive org-admin
  bypass reads `dissolved_at` under the counter lock and answers `404`, so an org admin's archive that waited
  behind a dissolve is `404`, not a `204` no-op. Writers answer `404` rather than the `409 conversation_archived`
  of W2-10, because a dissolved group no longer exists for them.
- A send repeated with its idempotency key answers `404` too, also when the first one committed before the dissolve:
  the membership check runs before the replay check, and a dissolve leaves no members. In an archived group, whose
  members stay, the repeated send still returns its message, as in W2-10.
- Notifications stay. A former member's notification row comes back restricted (`isRestricted: true`, `preview`
  and `target` null). Since W2-14 the unread count no longer counts it, and the badge drops live through
  `notification.restricted` ([docs/notifications.md](notifications.md)).
- The uploader keeps the owner and viewer tuples of their own blob, so the blob download route still serves
  the uploader's own file. That is not someone else's content.
- Pending buzzes for the group leave `GET /v1/buzzes`.

### Events

- `conversation.left`: `{ conversationId, reason: "dissolved" }`, one per removed roster row, to that user's
  `(orgId, userId)` only. Nobody else hears about a dissolve, and no `conversation.members_removed` is sent.
- `conversation.members_added`: `{ conversationId, userIds }`, only when assign-owner adds a target who was not on the roster.
- `conversation.owner_transferred`: `{ conversationId, fromUserId, toUserId, reason }`. `fromUserId` is `null` when
  the channel had no owner. Assign-owner sends `reason: "assigned"`.

### Audit

- `conversation.dissolved`, actor the caller, in the caller's org: metadata `{ conversationId, reason: "manual",
  memberCount, userIds, wasArchived }`. `userIds` lets an admin re-add people after a restore. Nothing reads it yet.
- `conversation.restored`, actor the caller: metadata `{ conversationId }`. Written only when a dissolved group comes back.
- `conversation.owner_assigned`, actor the caller: metadata `{ conversationId, fromUserId, toUserId, addedToRoster }`.

The audit trail is the control on assign-owner. The scope rule (step 4 above) is friction, not a guarantee: an org
admin can still dissolve, restore and assign themselves, because each step is allowed on its own. Each of the three
audits names the actor.

### Lock rules for dissolve, restore and assign-owner

- Dissolve: the counter row `FOR UPDATE`, then the whole roster `FOR UPDATE` in `id` order, then the roster rows are
  deleted, then the conversation row is updated, then tuples, audit and outbox. It never takes `org_members`, and
  it does not hold the conversation row while it waits on the roster, so a reaction that holds its roster row
  `FOR SHARE` and wants the conversation row `FOR SHARE` cannot form a cycle. A row an add committed after the
  roster lock is removed by the delete, which runs after the lock.
- Restore: the counter row `FOR UPDATE`, then the conversation row `FOR UPDATE`.
- Assign-owner: the counter row `FOR UPDATE`, then the target's `org_members` and `users` rows `FOR SHARE`
  (`lock_member_status`), then the whole roster `FOR UPDATE`. It writes no conversation row.
- The deactivation hand-over finds no roster row for a dissolved channel and skips it, so a deactivation that
  waits behind a dissolve writes no `owner_transferred`.

## W4-24 additions: voice message media

A voice message is an audio attachment that carries its length and a short waveform. The server
stores and returns both. It computes neither: the sender supplies them.

### Shapes

- Request item of `attachments`: `{ blobId: string, durationMs?: integer, waveform?: integer[] }`.
  Unknown keys are refused.
- Response: an attachment of a message carries `durationMs` and `waveform` when the sender set them.
  The keys are absent otherwise, not `null`, so an attachment without media is exactly
  `{ blobId, filename, contentType, sizeBytes }`. The same keys appear in the send response, in
  history, in a thread page, in a pin, on a replay and in the `message.created` payload.
- Storage: `message_attachments.duration_ms integer` (1 to 86,400,000) and `waveform bytea` (1 to 256
  bytes), both `NULL` for every other attachment.

### Routes

- `POST /v1/conversations/{id}/messages` takes `attachments` or `attachmentIds`. Both present, each not
  `null`, is `400 /attachments` `invalid`. `attachments: []` and `attachments: null` mean no attachments,
  as `attachmentIds: []` does.
- An attachment with `durationMs` or `waveform` needs a blob whose declared `contentType` starts with
  `audio/`. The declared type decides, because a sniffed type can be absent for valid audio. Nothing is
  written when this check fails.

### Bounds and error paths

Every error is `400 invalid_request` with `errors` (one entry per bad field), and all field errors of
one request are collected in one response. The field paths are JSON Pointers into the body.

| Field | Code | When |
|---|---|---|
| `/attachments` | `invalid` | Not a list; or both `attachments` and `attachmentIds` are present |
| `/attachments` | `too_many` | More than 10 items. No item is checked |
| `/attachments/{i}` | `invalid` | Not an object; a key other than `blobId`, `durationMs`, `waveform`; `durationMs` or `waveform` on a blob that is not audio |
| `/attachments/{i}/blobId` | `invalid` | Missing, not a string, not a UUID, or nil; a blob that is not ready, is in another org, or the caller may not view |
| `/attachments/{i}/blobId` | `duplicate` | The same blob id is repeated in one message |
| `/attachments/{i}/durationMs` | `invalid` | Not a JSON integer from 1 to 86400000. `0`, `86400001`, `1.5`, `1.0`, `"5"` and `true` all fail |
| `/attachments/{i}/waveform` | `invalid` | Not a list, an empty list, or more than 256 entries |
| `/attachments/{i}/waveform/{j}` | `invalid` | Entry `j` is not an integer from 0 to 255. One error per attachment: the first bad entry, the rest are not checked |

`durationMs` and `waveform` accept `null` as well as an absent key, and both mean no media.

The existing blob checks (ready, same org, viewer permission) report at `/attachments/{i}/blobId` when
the request used `attachments`. They report at `/attachmentIds/{i}` when it used `attachmentIds`, as
they always have. `attachmentIds` has no media, so it never reports at `/attachments`.

### Web mapping

The web records a waveform as floats from 0 to 1, one per bar. It sends each bar as an integer:
`round(p * 255)`. The server does not clamp or rescale. A bar outside 0 to 255 is `400` at `/attachments/{i}/waveform/{j}`.

## Deviations from `docs/ARCHITECTURE.md` §4.3

- `ext_dm` `dm_key` encodes both `(org_id, user_id)` pairs (`ext:{orgA}/{userA}:{orgB}/{userB}`) so
  the same two users connecting from different org pairs receive distinct conversations.
- Idempotency uniqueness is `(conversation_id, sender_id, client_msg_id)` rather than
  `(conversation_id, client_msg_id)` so one user's key never collides with another's.
- Reactions use a closed emoji list instead of free text, so both doors validate identically without a Unicode crate.
- Event types are `message.created` and `conversation.read` (matching W1-6's `<noun>.<past_tense>`
  convention) instead of `message.new` and `read.cursor`.
- Query parameters are `camelCase` (`afterSeq`, `beforeSeq`) rather than `snake_case`.
- An external group is a `channel` with an `is_external` flag rather than a new kind. §4.3 asks for
  no schema migration; one boolean column is the smallest change that makes "external" a fixed
  property chosen at creation.
- A contact may join an external group only through a member of the host org, or when the contact's
  org already has a member in the group. A third org cannot join without the host.

## W2-12 additions: @UserGroup mentions

`POST /v1/conversations/{id}/messages` takes `mentionGroupIds`, up to 10 user group ids beside
`mentionUserIds`. Each id is an `@GroupName` the composer picked. Error `too_many` on `/mentionGroupIds` above
10, and `invalid` on `/mentionGroupIds/{i}` for a value that is not a UUID.

The server reads the conversation's active members once, then resolves every named group in one query through
`UserGroupService::resolve_mention_groups`. The query reads every member row of each named group (at most 10
groups) and filters to the active non-guest members in SQL. It returns, per visible group, those who are in
the conversation and a count of those outside it. So its cost follows the group sizes, not the conversation
size (W2-15). A group the sender cannot see is plain text and notifies nobody: a guest sender sees no group,
and a deleted group or one in another organization is dropped without an error. The message stores the visible
ids in `mentionGroupIds`, so the client renders each `@GroupName` as a chip.

A group notifies its members who are active in the conversation. The sender is never notified, and a person
named again by a direct mention or by `@all` gets one `message.mentioned` row. A group member outside the
conversation is not added. The send response carries `groupMentionNotices`: one `{ groupId, notInConversation }`
per group with such members, so the composer can say how many were not notified. The notices are stored with the
message (`mention_group_notices`, W2-15), so an idempotent replay returns the first response's
`groupMentionNotices` as well as its message. A list omits them.

The idempotency hash covers the group ids the client sent, after parsing and before visibility, as `group:{id}`
entries next to the user ids. A replay after a group is deleted or a sender is demoted therefore returns the first
response in full: the message, its `mentionGroupIds` and its `groupMentionNotices` (W2-15). A send without groups
hashes as before. The demo transport follows the same rules.

## W2-15 additions: @UserGroup and time zone edge cases

Fixes for W2-12 (@UserGroup mentions), found after it merged. Both doors follow them.

- Repeats. `mentionGroupIds` and `mentionUserIds` follow the attachments rule. A repeated id is `400` with
  code `duplicate` on `/mentionGroupIds/<i>` or `/mentionUserIds/<i>`, at the index of the repeat, and joins
  the request's other field errors. The web composer removes repeats before it sends (`pruneMentions`,
  `pruneGroupMentions`), so a normal send never repeats one.
- A group deleted during a send. The handler resolves the groups before the send transaction opens, so a
  group can be deleted in between. The send transaction re-checks each visible group against `user_groups`
  for the sender's organization with `FOR SHARE`, and drops any that is gone before it stores anything. A
  dropped group is plain text: it is not stored, notifies nobody and yields no hint. The demo transport
  re-checks right before its write.
- A replay returns the first response. The sender's `groupMentionNotices` are stored with the message, so a
  replay with the same `Idempotency-Key` and body returns them, next to the stored `mentionGroupIds`.
- Resolution cost. The resolver reads every member row of each named group (at most 10 groups), so its cost
  follows the group sizes, not the conversation size.
- Members who are not counted. A member whose membership is deactivated, whose user is not `active` (for
  example `invited`), or who is a guest counts in neither `member_ids` nor the outside count. Notices and
  notifications skip them.
- The idempotency hash no longer deduplicates, because a repeat is rejected before hashing. Its sorted order is
  unchanged, so a valid replay still matches.
- Sends made before W2-15 was deployed. A replay of such a send whose body repeated a mention id now gets `400`
  `duplicate` instead of the stored message, and a replay of such a group-mention send returns an empty
  `groupMentionNotices`, because those hints were never stored. The web client never sends repeats.

## W2-13 additions: new members can see chat history

A channel has the setting `historyVisibleToNewMembers`, on by default. While it is off, a member who joins
sees only the messages that arrive after their join. Members who were already in the channel keep what
they could see. Turning it back on shows the full history to everyone.

### Storage

Migration `20261212090000_chat_history_visibility.sql`:

- `conversations.history_visible_to_new_members`, `true` for every existing row. A CHECK keeps it `true`
  for `dm` and `ext_dm`.
- `conversation_members.hidden_through_seq`: the member's cut, `0` for no cut. A CHECK keeps
  `last_read_seq >= hidden_through_seq`.
- `messages.thread_seq`: the root's `seq` for a reply, the message's own `seq` otherwise. A
  `BEFORE INSERT` trigger fills it when an insert leaves it out, and a CHECK ties it to `seq` and
  `thread_root_id`.
- `outbox_events.thread_seq`: set on `message.created`, `message.updated` and targeted rows about one
  message, so the dispatcher can filter recipients.

The cut is a seq, not a time. `created_at` is the start of the writing transaction, so it does not follow
commit order. A seq is assigned under the counter row lock, and a join reads `last_seq` under the same
lock, so every message is either before the join or after it.

### Visibility rule

A member sees message `m` when `m.thread_seq > hidden_through_seq` of the member's current roster row.
A reply to a hidden root is hidden with it, because its `thread_seq` is the root's seq. A visible root's
replies all come after it, so `replyCount` and `lastReplyAt` do not change. A hidden message answers
exactly like an unknown one.

### Joining and the setting

- A join into an existing channel takes the counter row `FOR UPDATE` first. With the setting on the cut is
  `0`; with it off the cut is the counter's `last_seq`. `last_read_seq` starts at the cut, so the hidden
  history is never unread.
- That covers the internal add (route 7) and the external-group add. An external newcomer's cut is read
  before the `members_added` system message is written, so the newcomer sees that message and starts with
  `unreadCount` 1.
- Creating a channel, a dm, an ext_dm and `seed-dev` use cut `0`. So does assign-owner (W2-11) for a
  newcomer: the owner controls the setting, and turning it on to see the history would also uncut
  everyone else.
- Turning the setting on sets every member's cut to `0` in the same transaction. Turning it off writes no
  roster row. After off, on, off, everyone present at the "on" keeps the full history, and only members
  who join after the last "off" are cut.
- Leave and rejoin: leaving deletes the roster row, so a rejoin gets a new cut from the setting at that
  moment. With the setting off, the rejoiner sees only what comes after the rejoin, as in Lark.

### Shapes

- `Conversation` gains `historyVisibleToNewMembers: boolean` (always `true` for `dm` and `ext_dm`) and
  `hiddenThroughSeq: number | null`, the caller's cut, `null` when it is `0`.
- `Member` gains `hiddenThroughSeq: number | null`, that member's cut, `null` when it is `0` (W2-21). A
  read receipt counts only the members who can see the message: a top-level message at `seq` counts a
  member whose cut is below `seq`, and a reply counts a member whose cut is below its root's seq. A
  newcomer's `lastReadSeq` starts at the cut, so without this rule they would count as a reader of
  history they cannot see.
- `lastSeq` stays the raw counter and `lastMessageAt` stays the conversation's. With a cut both can
  reflect a hidden reply. They affect ordering only and carry no content.
- `lastMessage` is the newest message the caller can see, or `null`.
- `unreadCount` is `max(0, lastSeq - lastReadSeq - h)`. `h` is `0` without a cut; with a cut it is the
  number of replies with `seq > lastReadSeq` whose `thread_seq` is at or below the cut. The same formula
  answers `GET /v1/conversations`, `GET /v1/conversations/{id}`, `PUT .../read` and the
  `conversation.read` event.

### Route

31. `PATCH /v1/conversations/{id}/settings` with `{ "historyVisibleToNewMembers": boolean }` ->
    `200 Conversation`, the caller's view.

Check order:

1. `{id}` is not a UUID: `400 invalid_request`.
2. The body is not an object, or has an unknown, duplicate or missing key, or a value that is not a
   boolean: `400 invalid_request`.
3. The caller is not a member (tuple and roster row): `404 not_found`. Another org's caller and the nil
   id get the same answer.
4. A `dm` or `ext_dm`: `409 conflict`.
5. The caller's group role is not `owner` or `admin`: `403 permission_denied`. Org owners and admins get
   no bypass, as on the W2-9 role change.
6. Dissolved: `404`. Archived: `409 conversation_archived`, also when the value would not change.
7. The value does not change: `200`, with no write, no audit and no event.

Locks: the counter row `FOR UPDATE`, the roster in `id` order (`lock_roster`), the caller's row, then
`ensure_writable`, then the conversation row update and, when turning on, the roster reset. Every join and
this route take the counter row first, so an add cannot miss a concurrent "on".

### Read paths

With a cut, every route below treats a hidden message as unknown:

- Route 9 in every paging mode, route 14, and route 15 for a hidden root (`404`, before the "is a reply"
  `400`).
- Route 20 leaves out hidden pins. The 100-pin limit still counts every pin in the conversation.
- Reactions, pin and unpin, buzz, the buzz list, buzz ack and card actions answer `404` at their "message
  unknown" step. Writes re-read the cut inside their transaction.
- Route 8 with a hidden `threadRootId` is `400` on `/threadRootId`.
- Route 21 answers `400` on `/recipientIds/<i>` for a recipient who cannot see the message, and `isAll`
  leaves such members out.
- Route 11 answers `404` unless the blob is attached to at least one message the caller can see.
- `GET /v1/buzzes` needs no change: it already drops recipient rows older than the caller's roster row.
- An idempotent replay of a top-level send still returns the original message even when the sender can
  no longer see it, because the replay check comes first (as in W2-10). It is the sender's own content.
  The returned message is hydrated as it is now, so its reactions, `replyCount`, `lastReplyAt` and pin
  state can include activity from after the sender's cut.
  A replay of a reply whose root the sender can no longer see is `400` on `/threadRootId`, because route 8
  checks `threadRootId` before the replay (PR2), and that root now reads as unknown.
- There is no server-side chat search. A future search must apply the same rule.

### Events and notifications

- `conversation.history_visibility_changed`: `{ conversationId, historyVisibleToNewMembers, changedBy }`
  to every active member with a direct tuple.
- The dispatcher drops a recipient of `message.created`, `message.updated` or a targeted row when the
  recipient's current cut hides the row's `thread_seq`. A pin, a reaction or a buzz on an old message
  therefore never reaches a cut member.
- Targeted rows (`message.mentioned`, `@all` and group mentions included, `message.replied`,
  `message.reacted`, `message.buzzed`) carry the message's `thread_seq`, so the same dispatcher filter
  drops a recipient who cannot see the message from the WebSocket fan-out. The notification consumer reads
  the outbox rows itself and drops the same recipients with the source's `visible()` check before it
  stores a draft, so no `chat_mention`, `chat_thread_reply`, `chat_reaction` or `chat_buzz` row reaches
  them. `message.buzzed` is also checked when it is written (route 21 above).
  A direct mention of such a member is still stored in `mentionUserIds`, and
  `groupMentionNotices.notInConversation` does not count them, because they are in the conversation.
- The notification source checks message targets against the viewer's current cut. A notification about
  a message the viewer can no longer see, for example after a leave and a rejoin with a cut, comes back
  restricted (`isRestricted: true`, `preview` and `target` null), as after a dissolve.

### Audit

`conversation.history_visibility_changed` in the caller's org, actor the caller, metadata
`{ conversationId, from, to }`.

### Client rules

- The Details panel shows the switch to owners and admins of a live channel. It is disabled while the
  group is archived and for everyone else, and absent in a dm or ext_dm.
- When `hiddenThroughSeq` is not `null` and no older page remains, the timeline starts with "Messages
  before you joined are hidden".
- On `conversation.history_visibility_changed`, update the flag. When it turns on, refetch the
  conversation, reload the open timeline and mark the other loaded conversations for reload.
- With a cut, seqs up to `lastSeq` can have holes, also at the tail. The client takes `unreadCount` from
  the server and does not raise it to `lastSeq - lastReadSeq`. An `afterSeq` catch-up records `lastSeq`
  before its first request and, once `nextCursor` is `null`, raises `loadedSeq` to that recorded value,
  never to a `lastSeq` that grew during the fetch. Marking read uses `max(loadedSeq, lastMessage.seq)`.
  A visible message that follows a hidden reply still costs one catch-up request. That is expected.
- A jump to a hidden message (a mention or a notification) opens the conversation and treats the `404`
  as "not available".

### Deviations

- `historyVisibleToNewMembers` is the name the ticket gives. It does not start with `is` or `has`, as
  docs/conventions.md asks of booleans.
- The index `idx_messages_conversation_id_seq_replies` adds `_replies` to the `idx_<table>_<columns>`
  pattern, because it is partial and a plain `(conversation_id, seq)` name is the unique constraint's.

## W2-17 additions: quote reply

A member can reply to an earlier message with a normal message that quotes it, as in Lark and Slack. The
quoting message is a top-level message in the main timeline, or a reply inside a thread. "Reply in thread"
is unchanged.

### Storage

Migration `20261213090000_chat_quote_reply.sql`:

- `messages.reply_to_message_id`, with a foreign key on `(conversation_id, reply_to_message_id)`, so a quote
  never leaves its conversation. Only a `text` message can quote, and never itself.
- The key is `ON DELETE NO ACTION`. A conversation purge deletes quoted and quoting rows in one statement, so it
  still works. A future single-message delete must be a soft delete that keeps the row; the quote then reads
  as unavailable.
- `outbox_events.quoted_thread_seq`: the `thread_seq` of the message quoted by the event's message, on
  `message.created` and `message.updated`. `insert_outbox_event` fills it, so no writer sets it by hand.

Only the reference is stored. The summary is rendered for each reader when the message is read.

### What can be quoted

- A top-level message can quote only a top-level message. The main timeline hides replies, so a quote of a
  reply there would point at a message the reader cannot see in place.
- A thread reply with `threadRootId` R can quote R or another reply of R. Such a quote has the same
  `thread_seq` as the reply, so a reader who sees the reply always sees the quote.
- A `card` can be quoted; its snippet is its title. A `system` message cannot.

### Route 8

8. (changed) `POST /v1/conversations/{id}/messages` accepts `replyToMessageId`. `null` counts as absent.
   - A value that is not a string is `400` on `/replyToMessageId` with code `invalid_type`. A string that is
     not a UUID, or the nil UUID, is `400` with code `invalid`. Both join the other field errors.
   - The target is checked inside the send transaction, after the idempotency replay and after the archive
     check. An unknown id, an id in another conversation, a message the sender's cut hides, a `system`
     message, and a message outside the scope above all get the same answer: `400 invalid_request` with one
     error on `/replyToMessageId`, code `invalid`. A hidden message is indistinguishable from a missing one.
   - Check order: `{id}` malformed `400`, not a member `404`, `ext_dm` inactive `403`, guest `@all` `403`, body
     fields `400`, `threadRootId` `400`, the counter lock, the replay, archived `409` or dissolved `404`, the
     quote target `400`, the write.
   - The request hash gains a `reply:{id}` part, with the id in lower-case hyphenated form, only when
     `replyToMessageId` is set. A send without it hashes as before. The same key with another quote, or with
     a quote added or removed, is `409`.
   - A replay returns the first message even when the quoted message is now hidden from the sender, because
     the target check comes after the replay. Its `quotedMessage` renders for the sender's current view.

### Shapes

- `Message` gains `quotedMessage: QuotedMessage | null`. It is `null` when the message quotes nothing. It is
  the only field of `Message` that depends on the reader.
- `QuotedMessage`: `{ messageId, isAvailable, senderId, senderDisplayName, kind, snippet, attachmentKind,
  attachmentCount, seq, threadRootId, createdAt }`.
  - `kind` is `text` or `card`.
  - `snippet` is the trimmed body cut to 140 Unicode scalar values. A message with a blank body and
    attachments gets the attachment wording of docs/notifications.md (`Sent a file: plan.pdf`). A card gets
    its title.
  - `attachmentKind` is `image` when every attachment is an image, `file` when any is not, `null` with
    none. `attachmentCount` counts the attachments.
  - `senderDisplayName` is the sender's current name, also after the sender left.
  - When the reader cannot see the quoted message, `isAvailable` is `false` and every other field is `null`,
    the id included.
- The request has no field beside `replyToMessageId`, and the response never echoes the id outside
  `quotedMessage`.

### Who sees the quote

A quote is available to a reader when the reader's cut (W2-13) is below the quoted message's `thread_seq`.
Messages are never edited or deleted today, and a former member or a dissolved group reads nothing, so the cut
is the only thing that varies between readers. Turning the history setting on makes the quote available on the
next read.

Every read path renders the quote for its caller: route 9 in every paging mode, routes 14, 15 and 20, the
send and replay responses, the pin routes and the card-action response.

### Events

- `message.created` and `message.updated` store the summary as a reader with no cut sees it. Every writer
  does this, whoever acts: a member whose cut hides the quote and who reacts to or pins the quoting message
  still sends the full summary to everyone else. The dispatcher puts the unavailable summary in the frame of
  each recipient whose cut is at or above `quoted_thread_seq`.
- A quote on a screen keeps its snippet and sender name until the next fetch. A card action that changes a
  card's title, or a renamed sender, sends no `message.updated` for the messages that quote it.
- `message.quoted`: `{ conversationId, messageId, senderId, recipientId, preview, quotedMessageId }`, one
  targeted row to the quoted message's author. It is written only in a `channel`, and only when the author is
  not the sender, is an active member with a direct tuple, and can see the quoted message. It carries the
  reply's `thread_seq`. A `dm` or `ext_dm` writes none, because `chat_dm` or the DM `chat_thread_reply`
  already reaches the other member. Notifications are in docs/notifications.md.

### Client rules

- "Reply" sits in the hover bar beside "Reply in thread", and in the message context menu (right-click, or
  Shift+F10 or the ContextMenu key with focus in the message), on text and card messages where sending is
  allowed. In the thread panel it quotes inside the thread.
  On a phone there is no hover bar: holding a message lifts it with reactions above and its actions below
  (Reply, Reply in thread, Copy text, Pin, Buzz), and pulling it to the right replies. Two fingers, a vertical
  scroll and a pointer cancel drop either gesture, Back closes the menu, and a message with nothing to offer
  ignores a hold. Copy text copies the whole message.
- The composer shows "Reply to {name}" and the snippet with a close button. Esc closes the bar without closing
  the thread panel or the room. The bar clears on a successful send and on a conversation switch, and stays
  after a failed send; a retry sends the same key and quote.
- A bubble shows the quote above its body. Clicking it highlights the quoted message for 2 seconds, loading
  up to 10 older pages to reach it; otherwise a toast says "Couldn't reach that message." In a thread, a
  quote of the root highlights the root. An unavailable quote reads "Message unavailable" and does nothing.

## W2-21 additions: timeline scroll, hover bar and toast placement

Client only. No API or storage change.

### Timeline scroll

The main timeline and the thread panel share `useTimelineScroll` (`apps/web/src/modules/chat/useTimelineScroll.ts`).

- Opening a conversation or a thread lands at the newest message.
- A red "New" line sits above the first message somebody else sent after the person's last read position
  when the room opened (`state/unreadStart.ts`). The span is kept until another room opens, because opening
  marks the room read at once. There is no line when the span may start in history that is not loaded yet,
  and messages that arrive while the room stays open get no line.
- Sending a message always scrolls to the newest message, wherever the view was.
- A reply or message from the person (whoever sent it from this client) that arrives scrolls to the newest message too.
- A switch to another conversation or thread always lands at the bottom. Only a highlight whose target is in
  the new timeline stops the landing.
- A message that arrives while the view is within 80 px of the bottom keeps the view pinned there. Away from
  the bottom, the view does not move and "Jump to latest" appears. Clicking it scrolls to the bottom.
- Older messages prepended at the top keep the visible message in place: the new `scrollTop` is the new
  scroll height minus the old scroll height plus the old `scrollTop`. This holds in the same commit as a new arrival.
- While a quote jump highlight is active, an arrival does not pull the view to the bottom (W2-17).
- The scroller sets `overflow-anchor: none`, so the browser does not shift the view a second time.
- A resize, a late image or a font changes the scroller or its content without a message. A `ResizeObserver`
  on the scroller and its children re-pins a view that was at the bottom, and never during a quote jump.

### Hover bar

From `lg` (1024 px), in a timeline at least 720 px wide (a `@container/timeline` query, so it follows the
room and not the window), the hover bar sits beside the hovered bubble, in the row's empty space: to its left
for the person's own messages, to its right for others, aligned with the bubble's top edge. It overlaps no
bubble. There a bubble is at most its usual width (560 px, 520 px for the person's own) and never wider than
the row minus the bar's room (`--toolbar-room`, 11.5 rem), so a long message still leaves the bar inside the
timeline. In a narrower timeline (a laptop with Details open) or below `lg`, the bar sits in the hovered
bubble's own top-right corner and the bubble keeps its 85% width instead of shrinking for the bar.
It is shown only on hover-capable devices.

### Toasts

On a desktop the app `Toaster` sits top right, level with the 48 px top bar (5 px from the top, 8 px
from the right). By design it covers the bar's global icons (search, bell, Copilot) for a few seconds
(`toasterPlacement.ts`); it never covers the room header's or the content's own actions (search, chips,
New, Share). On a phone (below 48rem, the app's own breakpoint, not sonner's 600 px) toasts sit at the
top, below the floating round buttons and the safe area. A toast never covers the composer at the bottom of a conversation.

### Bubbles

Laid out like WhatsApp and Telegram (`MessageRunView.tsx`, `MessageBubble.tsx`, `BubbleStamp.tsx`):

- In a channel, a run from another person opens with their name inside the first bubble, in the deep
  shade of their avatar's tone. A direct message leaves the name out; the header already says who it is.
- Every bubble carries its time in the bottom-right corner. The last line keeps room for it, so the time
  never covers a word; under a card or a file the time takes its own line.
- Own bubbles carry read ticks beside the time: one tick when nobody has read it, two when someone has.
  The label ("Read by 2 of 5") is the ticks' accessible name and tooltip.
- The avatar sits under a run's last bubble, which has a small tail pointing at it. The avatar's slot is
  as wide as the composer's + button (40 px, 46 px on a phone), so their centres and the text edges line up.
- The thread panel draws the root and the replies with the same bubbles as the timeline.
- Opening a thread on a desktop puts the cursor in the thread composer (`RoomDock`'s `focusField`),
  as in Slack, also when the root has to be fetched first and the composer mounts late. On a phone the
  keyboard would hide the root, and an archived room has no composer, so neither takes focus. Escape or
  closing the panel returns focus to the control that opened it.

### Details, the dock and the Pins page

- The room's info lives in one **Details** panel (`GroupInfoPanel.tsx`) for groups and direct messages.
  It opens from the room's name or avatar in the header and from the header's ⋯ menu. There is no
  separate info button.
- Details shows the room's avatar, name and member count (the person's role for a direct message), the
  description, the newest 3 pinned messages (`DetailsPins.tsx`) and, for a group, the member list.
  "Show all pinned" (more than 3) or "Manage pinned" opens the **Pins page** (`PinnedPanel.tsx`), whose
  Back button returns to Details.
- Details, the Pins page and a thread share one column, the **dock** (`RoomDock.tsx`). Only one of them is
  open at a time. From 1024 px the dock pushes the room aside (340 px wide, 240 ms); below 1024 px it
  covers the room, the room behind it is `inert` (no focus, no taps) and Back closes it. Escape closes the dock before the room, and focus returns to the
  control that opened it.
- When the pinned list cannot load, Details and the Pins page both say so and offer Try again. A failed
  load never reads as "No pinned messages".
- Presence (the coloured dot and "N available") shows only when the org can use the `presence` feature
  (`canAccess('presence')`). With it switched off, the header's second line keeps the member count, and no
  dot appears on the header avatar or in Details. Avatars in the timeline never carry a dot.

### Folders and the filter line

Client only. Folders live in `localStorage` per person (`achilles.chat.folders.v1.<userId>`,
`state/chatFolders.ts`); nobody else sees them and the server knows nothing of them.

- The line under the search holds the filters (All, Unread, Groups, DMs), then the person's folders in the
  order they were made (`ChatFilterRow.tsx`). One chip is chosen at a time; a folder lists its chats with no
  filter on top.
- The line never wraps. `fitChips` keeps the chosen chip, fills the rest in order, and moves what does not
  fit into a ⌄ More menu at the end (filters, then folders, then New folder). When everything fits, the line
  ends in + (New folder) instead. It measures again when the sidebar's width changes or a folder is added,
  removed or renamed.
- A folder name is 1 to 20 characters and a folder needs at least one chat. The chosen folder's chip carries
  a pencil that opens Edit folder.
- Deleting a folder takes no confirm: the chats stay, only the grouping goes. The toast offers Undo, which
  puts the folder back in its place.
- After Create or Save, focus lands on that folder's chip; after Delete, on the line's last control (More,
  or +).
