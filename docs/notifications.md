# Notification Center (W2-2, W2-14, W2-17)

Notifications come from `outbox_events` through registered `NotificationSource`s
(`crates/achilles-notify`). The demo transport (`apps/web/src/demo`) follows the same rules. This file
holds the rules W2-14 added; the base contract is W2-2's (`/v1/notifications*`,
`/v1/notification-settings`, frames `notification.created`, `notification.updated`, `notification.read`).

## Unread count follows visibility

The unread count counts a row only when the list would show it unrestricted. For every unread row the
count asks the row's source `visible(viewer, target)`, the same question the list asks, grouped by
source and distinct target. A row from a source that is not registered is not counted. A source that
cannot answer is an error, never a count: `GET /v1/notifications/unread-count` answers `500 internal`,
as the list does.

Every `unreadCount` uses this rule: the GET, mark-read, read-all, and every frame. The consumer counts
once per recipient per batch, after its transaction commits and before it publishes; when the count
fails for a recipient, that recipient's frames of the batch are dropped (the rows are stored, so the
next fetch shows them).

The chat source reads the targeted `conversation.left` event (leave, removal, dissolve) and asks for a
recount. The consumer then sends the frame:

- `notification.restricted`: `data = { unreadCount }`, to that user's `(orgId, userId)` only, even when
  the count did not change. Clients set the badge to `unreadCount` and refetch their notification
  lists, where the rows of that conversation now come back restricted. Clients that do not know the
  type ignore it.

## Chat kinds

All chat notifications use `source: "chat"`. Every draft passes the existing consumer checks: the actor
is never notified, the recipient is an active member, the source says the target is visible (guests by
their direct tuple only), and DND makes the row silent.

| Kind | From | Target | Group key | Group seq | Closed by |
|---|---|---|---|---|---|
| `chat_dm` | `message.created` in a `dm` or `ext_dm`, top-level messages only | `conversation:{id}` | `{conversationId}` | message `seq` | `conversation.read` |
| `chat_mention` | `message.mentioned` | `message:{id}` in the conversation | none | none | reading it |
| `chat_buzz` | `message.buzzed` | `message:{id}` in the conversation | none | none | reading it |
| `chat_thread_reply` | `message.replied` in a `channel`; the reply's `message.created` in a `dm` or `ext_dm` | `message:{rootId}` in the conversation | `thread:{rootId}` | reply `seq` | `conversation.read`, or reading it |
| `chat_reaction` | `message.reacted` | `message:{messageId}` in the conversation | `reaction:{messageId}:{reactorId}` | none | reading it |
| `chat_quote_reply` | `message.quoted`, in a `channel` only (W2-17) | `message:{quotingMessageId}` in the conversation | none | none | reading it |

Thread replies:

- In a channel, the recipients are those of `message.replied`: the root's author and earlier repliers,
  never the sender.
- In a `dm` or `ext_dm`, a reply notifies every other active member as `chat_thread_reply`, and no reply
  ever makes `chat_dm`. `message.replied` in a DM makes nothing, because the reply's `message.created`
  covers it. A retried `message.created` skips a member whose `last_read_seq` already covers the
  reply, as for `chat_dm`.
- One notification per person per message: a reply is not notified to a person the same message
  mentioned (the same transaction wrote a `message.mentioned` targeted at them). Mention wins. If that
  mention's ingest later fails for good, the person gets neither.
- Later replies in the same thread bump the unread row (`count` rises, the newest reply's preview and
  actor win).
- `conversation.read` up to `lastReadSeq` also marks read the reader's `chat_thread_reply` rows in that
  conversation whose group seq is at most `lastReadSeq` (`SourceAction::MarkReadByParent`).

Reactions:

- The author of the reacted message is notified, never the reactor themself.
- A draft with `once` is dropped when any row of its group exists, read or unread. So each reactor
  notifies an author once per message: a second emoji, or removing and adding a reaction again, does
  not notify again. Removing a reaction never notifies.
- The preview is `{emoji} {message preview}`, cut to 140 characters.

Quote replies (W2-17):

- The author of the quoted message is notified, never the sender, and only when they can see the quoted
  message. A `dm` or `ext_dm` makes no `chat_quote_reply`: `chat_dm` or the DM `chat_thread_reply` covers it.
- One notification per person per message. A mention (direct, group or `@all`) wins over a quote, and a quote
  wins over a thread reply. The source checks the outbox rows the same transaction wrote, as for thread
  replies. If the winning row's ingest fails for good, the person gets neither.
- The preview is the quoting message's preview, with the attachment wording when its body is blank.

A top-level DM message that also mentions the other member still makes both `chat_dm` and
`chat_mention`, as before W2-14.

## Docs comments and mentions (W4-4)

The `docs` source reads `doc.comment_created`, `doc.comment_mentioned`, `doc.comment_deleted` and
`doc.mentioned`, all `consumer_only` rows of the write's own transaction. A payload carries ids, never
comment text: the preview is read when the row is consumed, and a comment deleted by then makes
nothing. The consumer checks of the chat kinds apply.

| Kind | From | Recipients | Target | Preview | Group key | Group seq |
|---|---|---|---|---|---|---|
| `docs_comment_mention` | a new comment or an edit | the people it newly mentions | `doc_comment:{commentId}` in the document | the comment | none | none |
| `docs_comment_reply` | a reply | everyone who wrote or was mentioned in the thread before it, unless the reply mentions them | `doc_comment:{commentId}` in the document | the reply | none | none |
| `docs_mention` | `POST /v1/docs/{assetId}/mentions` | the reported people | `asset:{assetId}` | the title | `mention:{assetId}:{actorId}` | database clock, microseconds |

- The reply's recipient list is fixed in the event, under the thread lock. It is not filtered by
  access there: `visible()` drops a participant who may no longer comment.
- A comment row is never grouped. Each row points at one comment, so deleting that comment hides
  exactly its preview.
- A repeated body mention while unread raises `count` and, with a newer group seq, takes its time and
  preview.
- A row of a comment is visible while the comment exists, the document is not trashed and the viewer
  holds commenter. A `docs_mention` row needs view access only. Otherwise the row is restricted.
- `doc.comment_deleted` lists every deleted comment id. Each person with an unread row for one of them
  gets `notification.restricted` with the new count, also one an edit no longer mentions. A lost role
  or a trashed document sends no frame; the next count read is right.

## Work items

The `work` source reads `work_item.assigned`, `work_item.commented` and `work_item.transitioned`,
all `consumer_only` rows written in the same transaction as the change. Payloads carry ids and no
user text; previews are loaded when the row is consumed. The consumer checks apply (never the actor,
active member, `visible()` true, DND makes the row silent).

| Kind | From | Recipients | Target | Preview | Group key | Group seq |
|---|---|---|---|---|---|---|
| `work_assigned` | create, patch, bulk edit, capture when assignee changes to a person | new assignee, if still assigned when consumed | `work_item:{itemId}` | `{KEY} {title}`, or `{KEY} {title} and {N} more` for bulk edits | `assigned:{itemId}` | item `version` |
| `work_mention` | comment with `mentionIds` | everyone in `mentionIds` | `work_item:{itemId}` | `{KEY}: {body}` | `mention:{commentId}` (`once`) | none |
| `work_comment` | comment | assignee, reporter and watchers, minus `mentionIds` | `work_item:{itemId}` | `{KEY}: {body}` | `comment:{itemId}` | comment sequence |
| `work_status` | workflow transition | assignee, reporter and watchers | `work_item:{itemId}` | `{KEY} {title}: {Label}` | `status:{itemId}` | item `version` |

- One bulk edit produces at most one `work_assigned` notification per recipient, targeting the first
  item in request order that was assigned to them; items archived by the same change send nothing.
- Status labels are `Triage`, `Backlog`, `To do`, `In progress`, `In review`, `Done`, `Declined`.
- Previews are cut to 140 characters with `trim_preview`.
- `visible()` evaluates the shared `item_read` rule for the viewer. An item the viewer can no longer
  read is restricted; a lookup failure returns an error, never `true`.

## Previews of attachment-only messages

When a message's trimmed body is empty and it has attachments, its preview is, in this order:

| Attachments | Preview |
|---|---|
| all images (`contentType` starts with `image/`), one | `Sent an image` |
| all images, `n` of them | `Sent {n} images` |
| exactly one, not an image | `Sent a file: {filename}` |
| anything else, `n` of them | `Sent {n} files` |

Examples: `plan.pdf` gives `Sent a file: plan.pdf`; two PNGs `Sent 2 images`; a PDF and a PNG
`Sent 2 files`. The filename is the uploader's own text, not internal text. The preview is cut to 140
characters. It applies to every chat kind. Chat events are unchanged: the source builds the preview from
`message.created`'s `attachments`, or from the message's attachments when an event's `preview` is
`null`. A reaction on such a message previews `{emoji} Sent a file: plan.pdf`.

## Paging that survives a bump

A grouped row moves when a bump replaces its `occurredAt`, so a plain keyset cursor could skip it. The
cursor (opaque, version 2) also carries the snapshot xmin of the page query that issued it. A page asked
with such a cursor returns first the rows bumped at or after that snapshot that now sit above the
cursor (newest first), then the normal keyset rows, up to `limit`. Those moved rows do not count toward
`limit`, so a page can hold more than `limit` rows. More than 100 moved rows is `400 invalid_request` on
`cursor` ("Start again from the first page."). A version 1 cursor keeps the old behaviour. Moved rows
and the keyset rows come from one SQL statement, so they share one snapshot.

A later page can repeat a row an earlier page returned. Clients merge pages by `id` and keep the copy
with the later `occurredAt`. On `400` on `cursor` the client drops its pages and fetches page 1 again.

New rows above the cursor are not returned by later pages; they arrive through `notification.created`.

The demo transport plays the snapshot with a store-wide bump counter.

## Long transactions (W2-26)

The consumer reads `outbox_events` in `(tx_id, id)` order. It does not wait for the oldest open
transaction in the cluster (`pg_snapshot_xmin`), so a long transaction that never writes an outbox row
(a migration, a report, an idle-in-transaction session) delays no notification.

- Writer gate: every insert into `outbox_events` takes the shared advisory lock `(1313821766, 0)` in a
  row trigger, held until the transaction ends. Rows of later xids wait while a transaction with an
  older xid holds that lock in the same database, so one writer's rows are not read after rows a later
  transaction committed meanwhile.
- Passed transactions: the cursor may pass a transaction that is still open, for example one that took
  its xid on another table and writes its outbox row later. The scan stores each such xid in
  `outbox_consumer_pending_xids` in the same statement, under the same snapshot. Once the transaction
  ends, the consumer reads its rows by `tx_id` (in batches of at most 500, keeping `last_id`) and
  deletes the xid; a rolled-back or unrelated transaction has no rows and is just deleted.
- No row is skipped: every xid the cursor passes either had ended (its rows were visible to the scan)
  or is stored. No row is read twice: the cursor and the stored xids move in the transaction that
  stores the notifications, under the `FOR UPDATE` lock on the cursor row.
- The table holds about one row per transaction open at once. The lag warning counts unread rows of
  passed transactions too.

## Pruning

The consumer deletes ingest failures it gave up on (`attempts = 10`) once their `updated_at` is 7 days
old, at most 100 per tick, oldest first. It runs once a minute with the lag check. The 7 days leave time
to read the event after the error log line. Notification rows have no retention yet; nothing in the
design names one.

## Desktop alerts (web)

- An OS notification's tag is `{recipientId}:{stackKey}`, so a later alert for the same stack replaces it
  and one user's alert never replaces another user's.
- The web tracks every OS notification it shows per user. Logout closes all of that user's alerts in
  every tab: the tab that logs out tells the others through the same storage channel tab presence uses.
  `pagehide` closes every alert of the page, so a reload leaves none behind. A read elsewhere closes the
  alerts of the rows it marks.
- The notification center shows one desktop notifications control at a time. Until the user enables or
  answers "Not now", it is the first-time banner. After that it is the setting row. Browser permission
  `default`: a button asks the browser (inside the click), then turns alerts on for this user and clears
  an earlier "Not now". `granted`: an on and off switch for this user; turning it off counts as "Not
  now". `denied`: no button, and the text "Your browser blocks notifications for this site. Allow them
  in the browser's site settings, then reload." No Notification API: neither control shows. Every
  control reads the permission again after the browser answers.

## Texts

| Kind | Title (toast, list) | OS alert |
|---|---|---|
| `chat_thread_reply` | `{name} replied in a thread`; `{count} new replies in a thread` when `count > 1` | title `{name}`, body the preview, or `{count} new replies · {preview}` |
| `chat_reaction` | `{name} reacted to your message` | title `{name} reacted to your message`, body the preview |
| `chat_quote_reply` | `{name} replied to your message` | title `{name} replied to your message`, body the preview |
