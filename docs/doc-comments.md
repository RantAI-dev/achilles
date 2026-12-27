# Docs comments and mentions (W4-4)

The server's contract for comment threads on a Doc, the rules a client follows for anchors and
quotes, and the lock order of a write. Schemas are in `openapi.json`. Notification kinds are in
[notifications.md](notifications.md), the live frame's socket in [realtime.md](realtime.md). The
editor UI is not built yet.

## Access

The role is the one the workspace gives on the document: viewer, commenter or editor. A share link
gives no document role, so a link opener without a grant gets `404`.

| | no view access, other org, missing, not a doc | viewer | commenter | editor |
|---|---|---|---|---|
| Read threads and comments | 404 | 403 | yes | yes |
| Create a thread, reply | 404 | 403 | yes | yes |
| Edit a comment | 404 | 403 | own | own |
| Delete a reply | 404 | 403 | own | any |
| Delete a thread (delete its root comment) | 404 | 403 | own | any |
| Resolve, reopen | 404 | 403 | threads they started | any |
| Mention candidates, `scope=comments` | 404 | 403 | yes | yes |
| Mention candidates `scope=document`, `POST /mentions` | 404 | 403 | 403 | yes |

A viewer cannot read comments, so an outside viewer does not see the internal discussion.

The order of answers:

1. `400` for a body that is not the declared JSON shape, a bad path id, or a bad `status`, `scope` or
   `limit`.
2. On a read: `404` without view access, for another kind and for a trashed document, then `403` by
   role.
3. On a write, judged inside the transaction: `404` without view access or for another kind, `403`
   when the membership is not active, `409 asset_trashed` when trashed (for a viewer too), `403` by
   role, `404` for a thread or comment that is not on this document, `403` when the row is not the
   caller's, and last the `400`s on values (body, anchor, `quotedText`, mentions, the format of
   `Idempotency-Key`).

A write never commits after a revoke that committed first, direct or inherited: role, membership and
Trash are judged again inside the write transaction, after its locks.

A read judges access and reads its rows in one `REPEATABLE READ, READ ONLY` snapshot, so no answer
holds a row committed after a revoke that answer did not see.

## Routes

All under `/v1/docs/{assetId}`. A server that has them lists the capability `docs.comments`.
A request body on these routes may be 32 KiB (other routes take 16 KiB), enough for the largest
thread in four-byte characters. A larger one is `413 payload_too_large`.

| Route | Answer |
|---|---|
| `GET /comment-threads?status=open\|resolved\|all&limit&cursor` | threads, newest first; default `open`, `limit` 50, at most 100 |
| `POST /comment-threads` `{anchor: {start, end}, generation, quotedText, body, mentionUserIds?}` | `201` thread |
| `GET /comment-threads/{threadId}` | thread |
| `PATCH /comment-threads/{threadId}` `{isResolved}` | thread |
| `GET /comment-threads/{threadId}/comments?limit&cursor` | comments, oldest first, the root included |
| `POST /comment-threads/{threadId}/comments` `{body, mentionUserIds?}` | `201` comment |
| `GET /comments/{commentId}` | comment; a notification finds its `threadId` with it |
| `PATCH /comments/{commentId}` `{body, mentionUserIds?}` | comment |
| `DELETE /comments/{commentId}` | `204` |
| `GET /mention-candidates?q=&scope=comments\|document&cursor=` | `{data: [{id, displayName, isGuest}], nextCursor}` |
| `POST /mentions` `{userIds}` | `204` |

- A person is `{id, displayName}`. `author` and `resolvedBy` are `null` when the user is gone.
- `replyCount` leaves out the root. `lastReplyAt` is `null` without a reply.
- A body is 1 to 4000 characters after trimming. Newline and tab are allowed, other control characters
  are refused.
- A reply to a resolved thread reopens it in the same transaction, so text written while someone else
  resolves is not lost. Resolve and reopen are idempotent: `resolvedAt` and `resolvedBy` keep the
  first resolve.
- Deleting is a hard delete. Deleting the root comment deletes the thread with its replies. Every
  delete writes an audit row (`docs.comment_deleted` or `docs.comment_thread_deleted`) with ids and
  the author id, never text.
- An edit sets `editedAt`, replaces the body and the mentions, and notifies only the people it newly
  mentions.
- Duplicating a document copies no comments. Purging it removes them.

## Mentions

- `mentionUserIds` holds 0 to 20 ids after duplicates are dropped, `userIds` 1 to 20.
- Each id is the caller, or a person in the caller's mention set for the scope. One id outside it
  refuses the whole request with `400` on `/mentionUserIds` (`/userIds` on `POST /mentions`). The
  body is the same for an unknown id, another org's user, a deactivated member and a person without
  access.
- The caller's own id is accepted, stored and never notified.
- A missing `mentionUserIds` means none on create, and keeps the stored list on `PATCH`. Ids the
  comment already holds are not judged again, so an edit does not fail because someone lost access.
- The mention set of a member is every active member or guest of the org who holds commenter or better
  on the document (`scope=document`: viewer or better).
- The mention set of a guest is only the document's owner and the people who already wrote a comment
  there, filtered by the same access. The query starts from those people before the name search and
  the cursor, so another person in the directory never changes a guest's page.
- Candidates come 10 a page in name order, never with an email and never the caller. One page asks at
  most 200 name matches, so a page may be short or empty with a `nextCursor`. Follow it until it is
  `null`.
- A mention typed in the document body is reported by the client with `POST /mentions`. Send it only
  for text the server has acknowledged, and keep the same `Idempotency-Key` across retries.

## Idempotency

`Idempotency-Key` is optional on both creates and on `POST /mentions`. The request is the document,
the thread for a reply, the trimmed body and the mention ids as a set, and for a new thread also the
decoded anchor bytes, `generation` and `quotedText`. For `POST /mentions` it is the document and the
ids as a set.

The key is claimed before anything is written or reopened. The same key and request answers `201` with
the resource as it is now and changes nothing: a thread resolved since stays resolved and nobody is
notified again. Access is judged first, as usual, and a resource deleted since is `404`. The same key
with another request is `409 conflict`. A repeated `POST /mentions` is `204` and writes no event.

## Anchors and quotes (client rules)

A thread stores `anchor.start` and `anchor.end`, each the base64 of a Yjs v1 encoded relative
position of 1 to 128 bytes, the `generation` the client had, and `quotedText`, 1 to 500 characters.

- Both ends must name an item. A position that names only a type or the root (the end of a paragraph
  or of the document) is refused with `400`, because it would never detach. Make the start with
  `assoc >= 0` and the end with `assoc < 0`.
- Use `assoc` 0 and -1. The server takes only the range -128 to 127 and answers `400` on a larger
  one, which Yjs would write.
- The server decodes the bytes but does not check that the item exists: a client may comment on text
  whose update is not acknowledged yet.
- The quote of a range is one function, used when creating and when comparing: the text between the
  ends, text blocks joined by one newline, an inline or block node without text (an image, a mention,
  a rule) as `U+FFFC`, control characters other than newline and tab removed, no trimming and no
  Unicode normalization, then the first 500 Unicode code points. The server counts code points too and
  stores the quote as sent.

A restore changes no anchor. Generations of one document descend from the same snapshots, so an id
normally means the same text in each. It can differ when a client uses its clientID again after a
restore. So a client:

1. builds a new `Y.Doc` with a new clientID when the generation changes;
2. resolves an anchor in the document it has now;
3. when the thread's `generation` is not the current one, treats the thread as detached unless the
   quote of the resolved range equals `quotedText`;
4. treats an anchor that resolves to nothing or to an empty range as detached.

A detached thread stays in the list with its `quotedText`.

- **Text written anew.** Enter, a join, or a quote or list around a paragraph delete the items an
  anchor names while the words still stand. When an end's item is deleted, or nothing is between the
  ends, the client looks for `quotedText` once more in the top-level blocks from one end to the other
  and one block on either side, newlines left out on both sides. Exactly one match is the thread's
  text; none or several leave the result above. A quote of 500 code points is not looked for again,
  the stored anchor never changes, and in another generation the match must still equal the quote.
  When Yjs has already collected the item, the client uses the block it last saw that end in, so
  after a reload such a thread is detached.

## Live update

After a write commits, the document's open room sends every member with commenter or better the
`0x07` COMMENTS frame `{"threadId", "change"}`, `change` being `created`, `updated` or `deleted`.
It describes the thread: `created` for a new thread, `deleted` when the thread is gone, `updated` for
everything else. It holds no text. It is best effort and one server process only, so a client also
refetches when it rejoins and on focus.

## Lock order of a write

Every write takes its locks in this order, on one connection:

1. `organizations` `FOR KEY SHARE`;
2. the document's `workspace_assets` row `FOR SHARE`;
3. the access inputs: the caller's `org_members` row `FOR SHARE`, the team and the Space, and the
   groups a grant names (`lock_access_inputs`, shared with share links);
4. then, for a reply, the `doc_comment_threads` row `FOR UPDATE` and after it the idempotency key; for
   a new thread and for `POST /mentions`, the idempotency key only;
5. for resolve, edit and delete, the thread row `FOR UPDATE`, then the comment row.

A route that names only a comment reads its thread id without a lock, locks the thread, then reads the
comment again, so no write takes a comment lock before its thread. Grants, trash and purge lock the
asset row `FOR UPDATE`, and Space, team and group removals and a deactivation lock their own row
first, so each runs before or after a comment write and never in the middle of it.

## Slides

A comment thread on a slide of a deck, or on one object of it, follows everything above: access,
the order of answers, mentions, idempotency, limits, deletes, live update and lock order. Only what
follows differs. A server that has these routes lists the capability `slides.comments`.

- The routes are those of [Routes](#routes) at `/v1/slides/{assetId}`, without `POST /mentions`. A
  deck has no `document` scope: `?scope=document` is `400`. The id of a Doc is `404` here, as the id
  of a deck is under `/v1/docs`.
- `POST /comment-threads` takes `{anchor: {pageId, elementId?}, quotedText?, body, mentionUserIds?}`.
  A thread answers `anchor: {pageId, elementId}`, `elementId` being `null` for a thread on the slide
  itself, and `quotedText` or `null`. It has no `generation`.
- `pageId` and `elementId` are [ids of a deck](slides.md#ids-positions-and-names). Another form is
  `400` on `/anchor/pageId` or `/anchor/elementId`. The server does not open the deck: it does not
  check that the slide or object exists, and deleting one changes no thread. A client must expect a
  thread whose target is gone.
- `quotedText` is optional, 1 to 500 characters when given.
- The request of an `Idempotency-Key` holds the anchor and `quotedText` in place of the anchor bytes
  and `generation`. Docs and decks share the two scopes, so one key used on both is `409`.
- Notifications are those of a Doc, with the same kinds and the target
  `{type: "doc_comment", id: commentId, parentId: assetId}`; the asset tells the client which editor
  to open. Audit actions keep their `docs.` names.

## Images in a document

A document names an image as `/v1/blobs/<id>`. The server hands out bytes only for a blob that is
registered on that document, so a client does these steps in order:

1. `POST /v1/workspace/uploads` with `assetId`, then `PUT` the file to the returned URL and call
   `POST /v1/blobs/{id}/complete`.
2. `POST /v1/workspace/assets/{assetId}/images` with `{blobId}`. An image pasted from another
   document also names it: `{blobId, sourceAssetId}`. The answer is `201`, or `200` when the document
   already has the image: `{blobId, width, height, contentType, sizeBytes}`.
3. Insert `/v1/blobs/<id>` into the document. Register first: the socket accepts an unregistered blob,
   but nobody gets a URL for it.
4. To show it, `GET /v1/workspace/assets/{assetId}/images/{blobId}/download` for each image. The URL is
   inline and lasts 300 seconds, so fetch a new one when it expires.

These routes accept a Doc or a Slide. Registering needs editor, downloading needs viewer. An image is
a JPEG, PNG, WebP or GIF of at most 16384 by 16384 pixels; SVG is refused. A blob the caller neither
uploaded nor can paste from `sourceAssetId` is `404`, as an unknown id is. A copy of a document
keeps its images. An image that is registered and never inserted stops counting against the quota
when its upload reservation expires.

## Documents created from a chat

`POST /v1/conversations/{conversationId}/docs` `{title}` creates an empty Doc in the caller's My
Drive and gives the chat Editor. No message is copied into it. The answer is `201`
`{asset, membersWithAccess, membersWithoutAccess}`. The counts are the chat's active people other
than the caller: guests and people of other organizations are in the second one and need a direct
share.

Access follows the chat's roster. A person who joins gets it at once, and a person who leaves or is
removed loses it, live sockets included, unless another grant gives it. An archived chat keeps it.
Guests and other organizations get nothing through the chat. In the grant list the subject is
`{type: "conversation"}`, and its `displayName` is the chat name only for a reader who is in the
chat (a dm has none). Clients cannot create such a grant through the sharing routes.

Answers, in order: `401`; `404` when the caller is not in the chat; `403` for a guest; `400` for
the body and `Idempotency-Key` together; `409 conflict` for a chat another organization hosts
(every `ext_dm` too), because that organization decides who is a member; `409
conversation_archived`.

`Idempotency-Key` is optional and covers the chat and the title. A repeat answers `201` with the
same document and the counts of that moment, also after the chat was archived, and `404` once the
caller can no longer view the document. The same key with another chat or title is `409 conflict`.

The document, the grant, the key and the card (chat.md "`docs.document`") commit in one
transaction. It locks the caller's membership first, then writes the workspace rows, and takes the
chat's counter lock last. A caller deactivated or made a guest while the request runs gets `403`
and nothing is kept, on a repeat too.

## Markdown export

`GET /v1/docs/{assetId}/markdown` answers `200` `text/markdown; charset=utf-8` with
`Content-Disposition: attachment` (the document's title plus `.md`) and `Cache-Control: no-store`.
The file is rendered from the committed state, as `GET /v1/crdt/{assetId}/state` reads it, so an
edit that is not stored yet is not in it. Images are their alt text, so no URL of ours leaves.
Comments are not exported. The title is only the file name. Links outside http, https, mailto, tel,
root-relative and fragments keep their text and lose their target. Control characters, which a
terminal would obey, leave as spaces.

Whoever may view the document may export it, a guest with a grant included. Answers, in order:
`400` for a bad id; `401`; `404` for another kind, a trashed, missing or foreign document, or
without view access; `503` with `Retry-After` when every merge slot (shared with the state route) is
taken; `413 payload_too_large` for a document that would be cut or could pass 32 MiB. The size limit
is judged from an upper bound before anything is rendered, and a cut happens at the codec's full
limits (64 KiB per text block, 100,000 nodes, 20,000 top-level blocks, 500 table rows, 50 columns),
which live editing may exceed.

After rendering, one transaction judges the caller again under the access locks and writes the audit
row `docs.exported` (object: the asset). The file leaves only after it commits. A caller who lost
the view meanwhile gets `404`, one who was deactivated gets `403`, and neither leaves an audit row.
No database connection is held while the document is converted.

The demo door stores no document content, so its file is empty.
