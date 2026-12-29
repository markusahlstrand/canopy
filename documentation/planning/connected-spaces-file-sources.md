# Connected spaces on Substrat file sources

*Written 2026-10-26; updated 2026-10-27. The provider package and hosted landing path are built. It covers how the drive
vertical gets connected spaces back, with a3doc (Wolters Kluwer) as the first source. It is also
Substrat's second file-bearing provider, after Microsoft 365 channel files.*

## 1. Why this is needed

The portal had connected spaces: a Synology NAS or a GitHub repo, browsable as a space. They were
lost when the portal was retired (`eb25374`). `apps/api` still has the connectors, but nothing in
the product reaches them. The drive vertical has none. Its version model leaves room for them
(`drive_file_versions.source`, `external_key`, `etag`), and reading such a version answers 501:
"connector reads are not wired yet"
([file-content.ts](../../apps/drive-vertical/src/file-content.ts)).

The immediate need is a3doc, the document box a gestoría shares with its client. Invoices
forwarded by email ([#357](https://github.com/markusahlstrand/canopy/issues/357)) end up there,
and the Qonto → a3doc sync writes into it.

## 2. The decision: Substrat's file-source shape, with the connector kept in this repo

The connector **lives in Canopy** (`packages/connectors/a3docs`) and is written against Substrat's
connector interfaces. Where it **runs** depends on the deployment:

- **Self-hosted drive:** the vertical's host calls `registerConnector` with it directly, and
  Substrat doesn't change.
- **Hosted drive** (`substrat push`, how it ships today): Substrat 0.164.0 and CLI 0.50.0
  support vertical-defined connectors (upstream D-64 / PR #2635). The vertical declares
  `canopy.a3doc` through `src/connectors.ts` and mounts it on `mountPlatformSurface`.
  The platform retains the sealed credential, bindings and schedule, and calls the provider
  code in the vertical's worker with a `ScopedConnectionContext`. Network access uses the
  vertical's declared `outbound` hosts. No control-plane registration or npm publication is
  needed: the workspace package is bundled into the vertical.

The shared sync and upload engines still support the original self-hosted interfaces. Hosted
sweeps use smaller pages (25 documents, one page per call) to stay below the platform's limit
of 100 recorded outbound uses. Upload attempts are journalled through the connector-only
`drive/source-write-journal` operation **before** the provider call: ordinary connector-state
writes are committed only on success and cannot preserve an attempt whose response was lost.
The journal carries file ids, hashes and document ids, never credentials.

The landing keeps identities in `drive_source_items`, keyed by `(connection_id, item_id)` and
pointing at ordinary file/folder rows. Local uploads staged by `drive/send-source-file` are
adopted on their echo. Repeated attachment content is a no-op, including a retry that uploaded
identical bytes under a different attachment id after losing call-state. Unreferenced duplicate
or rejected attachments remain eligible for the platform's ordinary orphan sweep; no module
writes the kernel's attachment tables.

The platform calls the sweep every 15 minutes, and the a3doc connector decides whether that call
reads a3doc. It reads when a read is owed (Sync now, or an earlier read that did not finish), when a
file is on its way there, after a bind, and a day after the last full read; otherwise it returns
without a request to a3doc, a session renewal included. A folder someone opens is checked as before.
The drive keeps what is owed and when a3doc was last read (`source:due` in the journal), because a
sweep is not told whether a person asked for it, and because it survives a failed call. The other
sources read on every call.

The settings UI, per-space opt-in/folder selection, connected-space mutation restrictions,
write-failure display, and the live account check remain follow-up work in #358. This is not yet
an end-to-end user-facing connected-space feature. The manifest's automatic landing currently
uses the root folder on the platform's primary active install; it does not implement per-space
folder preferences.

Substrat already has the shape for a source that holds files
([connections.md §6.3](https://github.com/substrat-run/substrat/blob/main/docs/architecture/connections.md),
[rfc/file-bearing-sources.md](https://github.com/substrat-run/substrat/blob/main/docs/rfc/file-bearing-sources.md),
`@substrat-run/contracts` `file-source.ts`):

- **Reads are a sync that copies bytes in.** The connector sends `fileSourceChange` rows (upsert,
  content or delete, keyed by `itemId`) to an operation the vertical declares. The bytes arrive as
  **attachments** on the entity that operation names. So a connected file is an ordinary
  `source: 'blob'` version, and downloads, previews, offline and search work without changes. The
  one exception is a file over `FILE_SOURCE_MAX_FILE_BYTES` (50 MB), which lands **without bytes**
  (`content: 'too-large'`). It becomes a file row with no version and a durable
  `source_status: 'too-large'` (§4.2), never an `external` version. So the 501 path is never used.
- **Writes are events.** The vertical emits the provider's write event with a
  `fileSourceWriteRequest` payload (attachments plus `directory` plus a required `conflict`).
- **Credentials** are typed into the platform's own form (`requestConnectCredential`) and stored in the
  connection store. Canopy never sees them.
- **Binding.** The vertical declares in its manifest
  `connections: [{ provider, operation, permission, options }]`. The platform sweep then binds each
  connection of that provider to the scope through the provider's `bindScope` (#2316).

A drive **space is its own scope**, so "this space is backed by that a3doc account" is exactly one
binding.

The `StorageConnector` written for `apps/api` (branch `feat/connector-a3docs`) is not the
product path. Its `client.ts` stays as the base of the new package: the dependency-free WebAPI
client and the quirks verified against a live account (§3.1).

## 3. Canopy: `packages/connectors/a3docs`, Substrat file source #2

### 3.1 What the API gives us

These calls come from a3doc's own web app bundle. Reading was verified live; uploading was not.

- `signIn {tenant, user, password, devicePlatform: 13, deviceType: 0}` → `token`. The company's
  endpoint is found first via `GET <address-provider>/v1/Address/<companyCode>`.
- `ContainersTree` → the folder tree. The root is container `1` ("Todos"), and leaves carry
  `children: null`.
- `GetDocumentsExtended {containersIdsToSearch, searchChildContainers, pageIndex, pageSize,
  Order: "dateModified", Sort: "desc"}`. The root container ignores `searchChildContainers:
  false`.
- `Download {documentId}` → base64 `content`.
- `Upload {containersIds, content, customerId, extension, title, date: null}` → `documentId`.
  It always adds a new document.
- **No delete, rename, move or create-folder.** Every answer is HTTP 200 with an `errorCode`;
  `6` means the token is invalid. `Size` is in KB, and dates are Spanish wall-clock time.

### 3.2 Mapping onto the file-source contract

**Naming.** The package is `@canopy/connector-a3docs` in `packages/connectors/a3docs`, the
directory the `feat/connector-a3docs` branch already uses. The **provider id** stays `a3doc`,
because it's the product's name. So does the write event, `a3doc.files-requested`.

| Contract | a3doc |
|---|---|
| connection credential | company code, user and password, in the platform's form. The probe is `signIn` followed by `UserInfo`. It reports whether the role may upload (roles 1 and 6 may not), and the bind records that on the binding as `canUpload`. |
| binding `folder` | a container path. Default: the root |
| `itemId` (file) | `<documentId>@<containerId>`. A document filed in two containers appears twice, as two items. |
| `itemId` (folder) | `c<containerId>` |
| names | `<Title>.<ext>`, with slashes turned into `-`. **A name, once given to an item, is kept** in connector state (`itemId → name`) and changes only when that document's own title changes. When titles clash, the item that arrives later gets `(<Code>)` appended. Removing a sibling never renames another item, so a path never depends on its neighbours. A document the connector uploaded itself is given the `name` its write request asked for (found through the write ledger), which is what lets the vertical adopt its own upload (§4.3). |
| `lastModifiedAt` | `DateModified`, read as Europe/Madrid time |
| change feed | a3doc has none. Read newest-modified first and stop once `DateModified` is **older than the high-water mark minus an overlap window** (2 hours). Compare with `>=`. The window covers the repeated hour at the October DST change and ties on the high-water value. a3doc exposes no revision and no offset-bearing instant, so wall-clock `DateModified` is **not** a safe version key on its own. The connector keeps a per-item fingerprint (`DateModified` + `Size` + `Title`) and re-lands an item whenever any part changes. An item whose `DateModified` falls in an ambiguous (repeated) hour is not trusted on its fingerprint: the next daily full walk downloads it and compares its sha256 with the landed attachment's, landing new content on a mismatch. Re-sent changes are harmless because the landing is idempotent (§4.2). |
| delete | only on an answer about that item. For `<doc>@<c>`, ask `GetDocumentsExtended` scoped to container `c` and filtered to the document's `Code`. If it's there, it's held. If it's gone from `c` but `Download {documentId}` still answers, it's `moved-out`. If `Download` fails as gone, it's `deleted`. A walk's silence is never enough (the RFC's fourth invariant). |
| write event | `a3doc.files-requested`. `conflict: 'rename'` uploads a new document (a3doc keeps both). `'fail'` checks for the name and then uploads. That is **best-effort**: a3doc has no atomic create-if-absent, so two writers (or a person in a3doc's web app) can both pass the check. `'replace'` is refused at validation. **The write ledger** keys on the request's attachment. It records `attempted` (with the target container, title and attachment sha256) *before* calling `Upload`, and `documentId` after. `Upload` has no idempotency key, so a retry whose ledger row says `attempted` without a `documentId` (the response was lost) **reconciles before uploading again**. It searches the target container by title (`GetDocumentsExtended` with the title filter the web app uses, `AttributeId: 3`) for documents created since the attempt, downloads each match, and adopts the one whose sha256 equals the attachment's: its `documentId` is recorded and no second upload happens. Only when no match exists does it upload again. A same-titled document a person added with different bytes is never adopted. |
| upload customer | binding option `customerId`. When absent, the customer the bound documents already carry. |

### 3.3 What this asks of the platform

- **Q1 (where the walk runs).** Committing a second provider is one of the RFC's triggers for
  deciding it. This note doesn't decide it. a3doc is small (hundreds of documents) and can ship the
  way Microsoft 365 did (cursor and name map in connector state, its own bind) without blocking on
  the facet. It then becomes the second implementation the `FileSource` facet is extracted from.
- **Q2 (read-only).** It lives on the binding. An a3doc binding is read-write only when the probe
  says the role may upload (`canUpload`); otherwise it is read-only. Even read-write only allows
  adding.
- Nothing changes under `/internal/connections/*`.

## 4. Canopy: connected spaces in the drive vertical

1. **Permission and manifest.** Add `drive:land-source` to `DRIVE_PERMISSIONS`
   (`packages/scope-drive/spec/model.ts`; today it is only read, write and manage). No human role
   holds it, so provisioning gives it to no role. The landing declaration is what grants it to the
   connection, which #2316's bind verifies. `scope-drive` declares
   `connections: [{ provider: 'a3doc', operation: 'drive/land-source-change', permission:
   'drive:land-source' }]`. Later sources (Synology, GitHub, Microsoft 365) add rows here. They
   don't add new operations.
2. **The landing operation**, `drive/land-source-change`, receives one `fileSourceChange` per call.
   It is **keyed on `itemId`, never on path**. That needs a new column, `drive_files.source_item_id`,
   unique within the space (a trashed row keeps its value):
   - `upsert` with a known `itemId` on a **live** row: if `path` differs, rename or move that same
     row. Its id, versions and links survive. With a known `itemId` on a **trashed** row (the
     document came back into the folder): restore that row, then apply the path. With an unknown
     `itemId`: first try to **adopt** (§4.3), then create a row. When `content: 'follows'` it
     answers `{ entity }` naming the file. When `content: 'too-large'` the row gets
     `source_status: 'too-large'` and no version, and any earlier version stays current (or there
     is none). The drive then shows "Too large to copy from a3doc (over 50 MB)" in place of
     download and preview, leaves the file out of offline, and indexes its name only for search. A
     later upsert whose size is under the cap clears the status and asks for the bytes.
   - `content`: **guarded by `replaces`.** The landing compares `replaces` with the file's current
     state. If the file has no current version, `replaces` must be `null`. Otherwise it must equal
     the current version's `blob_ref`. When it matches, insert a `drive_file_versions` row
     (`source: 'blob'`, `blob_ref` = the landed attachment) and repoint
     `drive_files.current_version_id` to it, passing that current version as
     `expectedCurrentVersion` so a concurrent write fails rather than overwrites. History is the
     earlier version rows of that file (`file_id`); there is no `replaces` column. When the landed
     attachment is already the current `blob_ref` (a redelivery), it is a no-op. On any other
     mismatch the change is **stale** and is rejected: no version is written, and the landing
     removes the newly landed attachment so nothing points at orphaned bytes. The newer content
     the file already has is never replaced by an older one.
     **Recovering a failed call.** A call that fails keeps what it landed and loses its state writes,
     so a connector can hold an older `attachmentId` than the file. Two things keep that from
     reading as stale for ever: `replaces` also matches by content (an attachment of this file with
     the current version's bytes), and a file's `upsert` answers `current: { attachmentId, landed }`.
     When `landed` (this connection wrote it), the connector names that version in `replaces`. It
     must then know its bytes are no older than that version: by reading them after the answer (S3,
     and a3doc when it adopts this), or by never outliving the platform's lease on the binding
     (Qonto). When it is not `landed`, a person wrote it, and the change stays refused.
   - `delete` (`deleted` or `moved-out`): looks the `itemId` up among **live** rows only. If the
     row is already trashed, or there is none, the delete is a **no-op**, so a redelivered delete
     never renames or trashes anything twice. On a live row: **free the name, then trash.** A
     trashed file keeps its name, because `(folder_id, name)` is unique regardless of state
     (model.ts). So the row is first renamed to `<stem> (removed <short itemId>).<ext>`, then
     trashed. A later document with the same title can then land under the plain name. The delete
     applies to that one file and never cascades through a folder.
3. **Uploads are adopted, never duplicated.** This is required. An upload into a connected folder
   creates a local `drive_files` row with no `source_item_id`, marked as pending for the
   attachment it carries. It must land under a name free in that folder, or `(folder_id, name)`
   refuses it on the spot. The operation then emits `a3doc.files-requested` with that exact
   `name` and `conflict: 'rename'`. When the sync lands the new document, its name is the one
   requested, because the connector's name map honours the requested name. The landing finds the
   pending row in the same folder with that name and **adopts** it: it sets `source_item_id`
   instead of creating a second row, which `(folder_id, name)` would refuse anyway. A pending row
   whose write the connector reports as failed is marked failed and shown, never left looking
   synced.
4. **Connecting a space.** (Built in the space's settings.) The page asks for the folder, opens the
   platform's form for the login, and follows along until the source is bound: `drive/start-connect`,
   `drive/advance-connects`, and `drive/answer-connect-code` for a3doc's code page. All are gated on
   `drive:manage`.
   The space shows the source, when it last synced (from the binding's `lastSync`), whether
   uploads are allowed, and errors from the connection's sweep.
5. **What a connected space allows.** Upload into an existing folder, **only when the binding's
   `canUpload` is true**. Otherwise uploads are refused up front with the reason ("this a3doc user
   can't upload"), so a file is never stored locally that can never reach a3doc. New folders,
   rename, move and delete are always refused, in both the UI and the operations, because a3doc
   can't do them. The refusal says why.
6. **Leaving and rebinding.** Unbinding keeps the files (RFC Q4 = keep), and the space becomes an
   ordinary space. The kept rows **keep their `source_item_id`**, and the space records which
   account they came from (the connection's `externalAccountRef`, the a3doc company code). A later
   binding to the **same account** resumes those identities: its first sync finds them by
   `itemId`, so nothing is landed twice. A file given a new version in Canopy while unbound no longer
   matches the `replaces` a3doc sends, so a3doc's next content for it is rejected as above. The
   file is marked `source_status: 'diverged'` and shown as such, and nobody's edit is silently
   overwritten in either direction. A binding to a **different account** is
   allowed only after the old identities are cleared. That bind clears every `source_item_id` in
   the space first, so the old files stay as ordinary files and can never be mistaken for, or
   overwritten by, the new account's documents.

## 5. Sequence

Each step is its own PR.

| # | Repo | What |
|---|---|---|
| 1 | canopy | `packages/connectors/a3docs`, rebuilt as a Substrat connector: the client from `feat/connector-a3docs`, credential and probe (`canUpload`), bind/list/unbind, sweep to `fileSourceChange` (name map, overlap cursor, fingerprints with a content check for ambiguous-hour items, per-container delete check), write handler and a ledger that reconciles lost upload responses. It exports a `ConnectorRegistration`, is tested against a fixture provider, and builds to `dist` the way `@canopy/scope-drive` already does (`tsconfig.build.json`, `main: ./dist/src/index.js`). It is the first Canopy package to be **published** (see §6.4). |
| 2 | canopy | Done: use Substrat 0.164.0 / CLI 0.50.0 vertical-defined connectors; declare `canopy.a3doc` and bundle the provider with the worker. No upstream registration is needed. |
| 3 | canopy | `scope-drive`: `drive:land-source` in `DRIVE_PERMISSIONS`, the `connections` manifest row, `source_item_id` and `source_status` (`too-large` / `diverged`) with their migration and unique index, `drive/land-source-change` (keyed on `itemId`, adopt, restore-on-return, `replaces`-guarded content with stale-attachment cleanup, idempotent free-then-trash delete), the account recorded per space for rebinding, pending-upload rows, and the write operation that emits the event |
| 4 | canopy | drive UI: *Source* in the space settings (connect, status, last sync, upload allowed), and connected-space affordances (upload only, and only with `canUpload`) |
| 5 | both | live check against a real a3doc account, including **one agreed test upload**, since a3doc has no delete |

Synology and GitHub come back the same way afterwards. They are steps 1–2 again for each
provider, and that is when the shared `FileSource` facet is worth extracting.

### 5.1 S3 (second file source, built)

`packages/connectors/s3` (`canopy.s3`) is the second provider on this path, and the first
read-write one. Where it differs from a3doc:

- **Item ids are object keys** (folders: the key with a trailing `/`), so a retried sweep never
  mints a second identity. A move made from Canopy keeps its ids through a `s3:moves` entry in
  `drive/source-write-journal`, written before the copy.
- **Reads** list the prefix in key order (`start-after` cursor), compare ETags, and are cut into
  calls by a download budget. Deletes land only after a one-key listing of the item, for a file
  asked only once a `HEAD` found it gone. Where a `HEAD` is refused, because something in front of the
  storage passes it on as a `GET` and so breaks its signature, the same is asked with a `GET` of one byte.
  A refused check is never an answer about the file: it is neither gone nor unchanged, and the sync goes
  on with the next one. `Range` and `If-Match` on a read are sent unsigned, as a proxy may drop them.
- **Writes** cover all three conflict modes (create-only PUTs with `If-None-Match: *`, and an
  `x-amz-meta-canopy-write` tag so a retry recognises its own object) plus delete, move and mkdir
  through a second event, `s3.items-requested`, because `fileSourceWriteRequest` only adds files.
  That event's vocabulary is the candidate to lift into Substrat's contract once Synology needs it.
- **No echo:** a file sent from Canopy is landed with its own attachment, not downloaded back.
- **Every version goes out.** `drive/record-version` asks for the send in the same transaction as
  the version, so an upload, an online save, a WebDAV write, a flow's copy and a restored version
  all reach the bucket. What each source takes, and how, is one entry per connector in
  `packages/scope-drive/src/source-writes.ts`; a source without an entry is sent nothing.
- **What a write may replace.** The drive asks for `replace` and the connector decides
  (`replaceKnown` in `packages/connectors/s3/src/files.ts`), so a wrong guess in the drive cannot
  destroy a file. A replace never overwrites content Canopy has neither written nor copied, or that
  changed since Canopy last knew it:
  - nothing there: create-only (`If-None-Match: *`);
  - the ETag is the one held for this key, and the held content was copied or written by Canopy for
    this same file (a space bound to one of its own subfolders can hold another file's there):
    replaced, with `If-Match` on that ETag. One `HEAD` and one `PUT`;
  - otherwise (the note of an earlier write was lost, or the server gives no ETag) the object is read
    and compared byte for byte with this file's own attachments. Equal: replaced;
  - anything else is refused like a taken name. In a backup folder the bucket's file is then shown and
    the person's stays in its version history; outside, the person's version stays current, marked as
    not sent.

  A server that rejects `If-Match` is asked again without it, if the object is still the one that was
  checked. **What is left open:** on a server that ignores `If-Match`, gives no ETag, or rejects the
  condition, a change made between the check and the `PUT` is overwritten. The comparison by content
  needs Canopy's own copy; without one the save is refused, never forced.
  Connected again on another folder, the space drops the sends still out.
- **A deleted object takes only what it held.** When the bucket's file goes, a version written here
  that never got there stays live (and is shown again if the bucket's file was shown in its place),
  so Retry can write the free name. A version that did arrive is trashed with its object.
- **How a send went** is kept on the file's pending row, through the `s3:send:<file>` journal key
  (`apps/drive-vertical/src/source-sends.ts`). A late delivery of replaced content writes nothing.
- **A file whose content is only in the bucket** has no version here and is not an empty file:
  "New", the assistant, a flow and WebDAV refuse or take another name rather than write over it.
- **Never sent:** each sweep asks for files written since the space was connected that have no
  source item and no send. Files from before the connection stay in Canopy until written again.

- **Errors** tell four answers apart: the platform refusing the host (`EgressRefusedError`),
  something in front of the storage answering instead (`NotStorageError`), S3's own codes
  (`S3Error`), and no answer. Only S3's own refusal counts against the key.
- **A write is done when the storage says so**, not on any 2xx: a `CopyObjectResult`, an ETag and no
  body (PUT), a 204 (DELETE). Without that sign the bucket is asked before the write is retried.
- **A download is stored only when it is confirmed as the listed object**, with or without an ETag in
  the listing: by its size, its ETag or its date, or for a gzipped object by the headers of the packed
  answer. Anything else fails the call and is asked for again. Without an ETag, a version sent from
  Canopy is recognised by its content, read back once.
- **An item the drive refuses is skipped, not the space.** The reason is kept in the connector's state
  (`s3:refused`) and shown on the folder, through the same notice a3doc uses. Each pass tries it again,
  without a new download while the object is the same. What is under a refused folder waits with it. A
  skipped item is never read as deleted, and its content never counts as known to a `replace`. More than
  50 newly refused in one pass fails the sync, as does any error that is not about one item.

**Changes made from Canopy (#510).** Rename, move, delete and new folder are routed to the source in any
connected space whose connector declares them (`can`, `changes.event`, `limits`) and whose login may write:

- **The space changes when the storage has.** `packages/scope-drive/src/source-changes.ts` records what was
  asked and emits the connector's own event. The connector carries it out and lands the result, so a file
  keeps its id, and with it its links, versions, access and Memory. Nothing is copied to R2.
- **A change is on its way, done, or failed with a reason.** The connector answers in the write journal
  under `change:<id>`. `more` asks for another delivery, so a big folder takes several. After 20 minutes
  without an answer it reads as failed, and a later delivery of it does nothing.
- **Delete is for good on the storage.** What Canopy holds a copy of goes to Canopy's trash, for download
  only; restoring is refused. Without a copy nothing is kept. The app says which before anything is asked.
- **Nothing is deleted at a source without a person's yes.** The drive refuses a delete in a connected space
  unless the request says it was confirmed (`refuseUnconfirmed`), also when a failed one is tried again. The
  app says so after its dialog. The assistant's endpoint never passes it on, so over MCP every such delete
  is refused. Flows and jobs delete nothing. Canopy's own trash, which can be undone, asks for nothing.
- **A delete confirms what was counted.** The folder's dialog sends back a mark of what it counted (`seen`),
  and a retry without the same contents is refused, so the dialog opens again with the new count. The change
  keeps the list of what was confirmed, so a file or folder that comes in after that stops the delete.
- **One file is deleted without a dialog, with Undo for 10 seconds** (`delete-after-undo`). The wait is the
  drive's: the event leaves at once, and the delivery holds it until the time is over before it asks the
  storage for anything. So a closed page neither hurries the delete nor loses it: it goes through, unless it
  was undone. Deliveries for the same space wait behind it. A file with a version the storage never got is
  refused this way and gets the dialog.
- **A new folder can be here first**, where the connector declares `changes.newFolders: 'here-first'`: storages
  that know only paths. The row is made at once and used at once; the marker goes after it. Rename, move and
  delete of an empty folder only Canopy has are done in Canopy. A folder is "only here" while neither it nor
  anything in it has a link to the source; what is on its way there is waited for. A listing without it never
  removes it, and a folder that turns up by its path joins the row. Sources with folder ids of their own make
  the folder first, as before.
- **S3 writes no folder marker** (owner decision, 2026-12-21). A new folder is Canopy's alone: `mkdir` lands it
  and asks the storage nothing, and it reaches the storage with its first file (`name/file`). A folder Canopy
  made or filled is *kept*: no listing takes it away, also once its last file is gone; only a person deleting
  it does. An empty kept folder is renamed, moved and deleted without asking the storage. Markers were dropped
  because rclone `serve s3` before 1.76 saved `name/` as an empty file `name`, which nothing could be put under.
  Those empty files are removed where Canopy holds a folder of that name: at the next sync (a few per call) or
  at the first write into the folder, which is then made once more. Only an object of exactly 0 bytes, only
  with `If-Match` on the ETag just read, and only on a storage measured to honour that on a DELETE (a probe on
  an object of Canopy's own, kept an hour); rclone 1.75 does not, so there the file stays and the person is
  told to update rclone. What was removed is kept in the connector's `s3:cleaned`.
- **Limits come from the declaration** (S3: 40 objects in a folder move, 20 items in one delete).
- **An upload is done when the storage confirms the write**, not at the next sync: the connector lands the
  file as soon as its `PUT` is confirmed. A listing from before that (a cached one, or one already being
  read) neither takes the file away nor brings earlier content back. The other side of this: a file
  deleted on the storage right after its upload is shown for up to 10 minutes.
- **A change asked for during the upload waits for it** (`waiting`). Nothing is asked of the source until the
  file has arrived; then it is checked again and made. It fails with the upload, and can be cancelled.
  This is for files. A folder that holds a file still uploading is refused until it has arrived.
  A delete with Undo waits too: its 10 seconds run from the click, and it can be undone for as long as the
  upload takes. Until then nothing new can be written to that file, since the delete would take it along.
- **A file lands with the folders above it**, so a folder that only its first file made at the storage can be
  renamed, moved or deleted at once. A folder only Canopy has stays where it is while a file in it is
  `unconfirmed`: the storage may have that file at the old path.
- **No upload is on its way for ever.** After 20 minutes without a word it is `unconfirmed`, with Retry, also
  one left by an earlier version. Retry finds what an earlier try wrote and makes no second copy. Only for
  sources that are told which version they are sent (`sendsWithVersion`): another could file it twice.
- **WebDAV refuses** delete, move and new folder in a connected space: it has no way to say "on its way".

Still open for S3: folders made along the way when a file is sent to a path that is not there yet, and
emptying Canopy's trash after 30 days, which nothing does today.
A provider that ignores `If-None-Match` (older MinIO, some B2 setups) turns `fail` into overwrite, and
leaves the same moment open when a `replace` finds nothing there.

## 6. Open questions

1. **The extension format on `Upload`.** The web app sends `entireExtension.toLowerCase()`, so
   probably `.pdf` with the dot. This needs confirming in the step-5 upload.
2. **The cost of the delete check.** One scoped `GetDocumentsExtended` per held item per pass is
   fine at hundreds of documents. At thousands, the check should run in batches spread over
   passes, with a budget.
3. **Reporting a failed write back to the vertical.** §4.3 needs the connector to say when an
   upload failed for good. Is that a `fileSourceChange` the contract lacks today, or the write's
   dead-letter as Microsoft 365 already reports it?
4. **Publishing.** `@canopy/scope-drive` shows how to build a Canopy package, but it is
   `"private": true`. Nothing in Canopy has been published yet. Is it an npm publish of
   `@canopy/connector-a3docs`, or does Substrat vendor a pinned tarball? It depends on what the
   control plane's deploy accepts. **Resolved:** vertical-defined connectors bundle the workspace package; publishing is optional for reuse.
5. **Many spaces, one account.** Binding one a3doc connection into several spaces (say, per
   container) needs the binding `folder` option set per scope, not from the manifest. Is that a
   platform change (#2316 binds from a manifest-wide declaration)?
   **Resolved** by substrat#2732 (Substrat 0.170): the landing is `bind: 'on-request'`, so the
   platform's pass binds nothing for it. Each space asks for its **own** connection
   and binding, with its own `folder`, from inside its operations (`requestConnectCredential`,
   `requestConnectionBind`, `requestConnectionUnbind`; Substrat 0.270 removed the vertical-host calls
   that did this). Two spaces on one a3doc account hold two connections. Built in
   `packages/scope-drive/src/connects.ts` and `apps/drive-vertical/src/connect-routes.ts`;
   `drive_source` (migration 0013) records the binding in the space.
