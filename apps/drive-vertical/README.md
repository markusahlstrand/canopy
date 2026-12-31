# @canopy/drive-vertical

Canopy's drive, packaged as a deployable Substrat vertical: **one Durable Object per
space**, the kernel's permission model, and no control plane of its own.

```
src/worker.ts      the deployable worker — ScopeDO, IdentityDO, SweeperDO, the auth seam
src/provision.ts   what `substrat push` reads: modules, roles, grant shapes
wrangler.jsonc     local `wrangler dev` only — the hosted deploy authors no wrangler config
```

The drive itself is [`@canopy/scope-drive`](../../packages/scope-drive). This app is the
deployment shell around it.

## Deploying to the platform

```sh
pnpm --filter @canopy/scope-drive build     # the vertical is bundled, so the package ships dist
pnpm --filter @canopy/drive-vertical check  # boundary-lint + the permission surface + its digest
substrat login                              # browser round-trip; the CLI session expires
pnpm --filter @canopy/drive-vertical push
```

`check` needs no credentials and is the one to run in CI. `push` uploads the worker,
registers the permission surface under the workspace tenant, and hands the platform the
`runtimeNeeds` from `package.json` — the bindings, the node-compat flag and the entry.
**No wrangler config is involved in that path**: anything in `wrangler.jsonc` is invisible
to a pushed install, by design.

### Startup heap budget

The platform warns when a pushed app holds more than 60 MB of JavaScript heap once its modules
have loaded, and Cloudflare may then refuse the upload for taking too long to start (error
10021). `pnpm lint:startup-heap` (also a CI step) bundles the worker the way a push does,
imports it in a clean Node process and fails above the budget in `scripts/startup-heap.mjs`.
`--report` shows roughly which package's module scope built what.

Most of the number is the platform's own packages (their schemas, and the bundle's source text,
which V8 keeps on the heap). What this app controls: do not build large things at import, and put
a library that is only needed on a rare path behind `await import(...)`. `@canopy/plugin-sources`
does that for `fflate` (4.4 MB), through its `./zip` entry, which only the browser and the zip
branch of `resolvePlugin` load.

## Hosts this app may call

The platform refuses any request to a host that is not in `substrat.outbound` in
`package.json`, with a 403 marked `x-substrat-egress: refused`. The list is fixed per version.

An address a person typed is the exception. The S3 `endpoint` and the feed `url` are connector fields
marked `reaches: true`, so that connection may call the exact host that was typed into the platform's
own form ([substrat#4846](https://github.com/substrat-run/substrat/issues/4846)): https on the
ordinary port, a public name, and no `?`, `#` or sign-in in the address. An address stored before the
field was marked does not count until it is typed in again.

`s3.ahlstrand.es` is still listed by name for that reason: one S3 connection is older than the mark.
Remove it once that connection's details have been entered again.

## What an install gets, and what it does not

A fresh install **authenticates nobody**. There is no dev header and no fallback caller —
a header naming the caller is an impersonation bypass one environment variable from being
live, so the worker resolves a principal exactly one way: the configured OIDC issuer
verifies the request, and the tenant's `IdentityDO` maps that subject to a principal in
this scope. Until an install is given an issuer, every `/api/*` call is 401 and that is
the correct state.

The issuer arrives as one delivered value (`substrat:auth`, written by the dashboard's
Identity tab and read through `instanceAuthFor`), so one serving script runs many issuers
and a tenant's choice is a tenant's. `AUTH_PROVIDER=oidc` + `OIDC_ISSUER` is the
standalone fallback. Point it at authhero, or anything else that speaks OIDC — that is
configuration, not code.

The browser session is established at `/api/auth/login|callback|logout`, which the
provider itself serves; this vertical runs no credential store and hosts no sign-up.

At provision the platform names an owner: the worker records it in `IdentityDO` (so the
first sign-in claims the seat), adds the scope to this deployment's sweep roster, and
assigns the `owner` role — which holds all three drive keys scope-wide, because the owner
of a space may write anywhere in their own space. A `member` reads; write below the root
is a grant on a folder. If the owner never signs in, the platform can mint a claim link
once the first-sign-in window closes.

## Local

```sh
pnpm --filter @canopy/drive-vertical dev    # wrangler dev with ALLOW_DEV_NODE=true
```

`ALLOW_DEV_NODE` addresses an instance when no router asserted one. It is an **address,
not an identity** — it says which space an un-routed request belongs to and grants nobody
anything.

## Bytes

A write is three hops, and the shape is forced rather than chosen: an attachment binds to
an entity, so the file row must exist before bytes can attach to it, and bytes must not
ride `invoke` — a structured-clone pipe under per-scope serialization is the wrong path
for megabytes.

```
POST /api/folders/{folderId}/content?name=report.pdf   (raw body, ≤ 95 MB)
  → drive/ensure-file          the row bytes will hang off
  → attachments.upload         bytes to the per-tenant store, sha256 at rest
  → drive/record-version       the version names the attachment

GET  /api/files/{fileId}/content
  → drive/get-file             which version is current
  → attachments.open           gated by the declared target's read key
```

The store is platform-minted, one bucket per tenant, bound as `BLOBS__<tenantId>` and
declared in `substrat.runtimeNeeds.blobStores`. The vertical never names a bucket and
never builds a key: per-scope isolation inside the store is the kernel's derived prefix.

Access is the kernel's too — `attachmentTargets` in the manifest binds file bytes to
`drive:read` / `drive:write`, per entity, so a grant narrowed to one folder reaches the
bytes under it and nothing else. The drive holds no second rule about who may download
what.

An upload is **bounded at 95 MB**, or 50 MB where the space sends its files on to a source
(`src/upload-size.ts`). Up to 25 MB it is read whole, bounded again while reading, because
`content-length` can be absent or wrong. A larger one is handed to the attachment surface as
a stream, since an isolate has 128 MB for everything it is doing: Substrat hashes and counts
it on its way into the store, and one of another size than it said is not stored. The ceiling
is Cloudflare's, which takes no request over 100 MB. In a space with its own S3 storage the
app sends anything over 25 MB straight there, with no such limit.

`record-version` **verifies rather than trusts**: it carries a URL, so it reads the
attachment row itself, refuses an id belonging to another file, and takes `size` and
`mime` from the row. A version cannot describe bytes as something they are not, and a
file's history cannot record a write that never happened.

A version whose source is a connected system refuses with a 501 that says so, rather than
serving an empty body that reads as an empty file.

## Text extraction and backfill

In a space connected to a source, the new version also goes on to that source. What each source
takes is one entry per connector in `packages/scope-drive/src/source-writes.ts`. An S3 space asks for
the send with the version itself, so every writer is covered (upload, online save, WebDAV, a flow's
copy, a restored version). An a3doc space is sent uploads and flow copies in a step of its own, with
their categories. The file shows a send that failed, and **Retry** sends it again.

Content search reads the kernel's attachment text (#169). Each upload queues extraction
inside the same transaction as the upload. The supported types are text, Markdown, CSV,
HTML, DOCX, XLSX, PPTX and PDF; a generic type is read by its file extension.

After an upload, a text save or a WebDAV write, the worker runs the scope's due jobs once
the response has been sent, so new content is searchable within seconds. The sweeper runs
them every two minutes as a backstop, together with the kernel's one-off backfill for
attachments that predate extraction. The kernel bounds each extraction in size, time and
memory and records why a file has no text: `empty` (for example a scan), `unsupported`,
or `failed`.

`drive/search` ranks content matches by bm25 beside name and metadata matches. It reads the
kernel's index directly, because the public `ScopeAttachments.search` returns no score and
no snippet. A match counts only for the file's current version, and every hit is
permission-checked. The kernel indexes whole words with prefix matching, so `inv` finds
"invoice", but a fragment from the middle of a word does not match. `GET
/api/files/:id/text` reports the current version's status, and a space administrator can
run due extraction now with `POST /api/maintenance/text-backfill`.

## Viewers

The viewers that come with Canopy (images, PDF, Markdown, text, CSV, sound and film) are in
`app/src/v2/documents/viewers`. The drive also loads viewers people have added, at runtime. Those
run in opaque-origin iframes, are handed the open file and nothing else, and register their file
matches from `canopy.json`. Settings, Viewers offers ready-made ones, local files, and GitHub, npm
or ZIP imports. See [How plugins work](../../documentation/03-how-plugins-work.md) and
[Writing a plugin](../../documentation/05-writing-a-plugin.md) for the contract. The
[viewer decision](../../documentation/planning/web-component-viewers.md)
records the earlier bundled-viewer design. The old portal's build-time registration is retired.

## Event feed

`GET /api/changes` pages file and folder metadata invalidations from the scope's
Substrat outbox, using event ids as exclusive cursors. Each returned entity is
checked with `drive:read`; a trashed file is returned as a tombstone (`file: null`).
The response contains current metadata so replaying an old event cannot resurrect
an obsolete name or version. It contains no bytes. The browser
reads a space's tree once (`GET /api/tree`), keeps its names in IndexedDB (`app/src/tree-store.ts`)
and applies later pages, committing rows and cursor together under the current login. A folder is
drawn from that copy once the space has answered on this page, and the live answer wins. Signing out,
a 401 for the session and a refused space clear it, in every tab. No file bytes are kept, and Canopy
needs a connection.

## Historical versions

`GET /api/files/{fileId}/versions/{versionId}` resolves a historical version only
when it belongs to that live file and the principal holds `drive:read` on the file.
`GET /api/files/{fileId}/versions/{versionId}/content` opens that version's attachment
through the same authenticated, scope-local read and attachment gates as current bytes.
Historical reads do not change the current version. Trashed files and mismatched
version ids are refused; connected-source bytes still return 501.

Writers can restore an older stored version as a new current history entry, and
mark versions to keep. The designation persists; pruning is not yet wired in the
vertical. The Versions tab loads older pages through the API’s continuation links
and retains the loaded rows when a page fails so the user can retry.

## Descriptions and labels

The preview’s Details tab reads and edits descriptive metadata with file-level
permissions. Revisions protect against stale edits. Labels carry no access rights.
Search matches names, current extracted text, descriptions and labels; the kernel’s
FTS triggers update metadata search in the same write. Metadata hits are distinguished
in the palette and are filtered through the live file’s read permission.

**Document AI** fills these in for new uploads when a space administrator turns on
*Label new uploads automatically* in space settings. Each browser, WebDAV or editor write
starts a kernel job run for that file (`@canopy/scope-drive` / `auto-label`, instance =
file id). The run waits until the kernel has indexed the file's text, retrying with
backoff, so it does not matter whether the upload's own `runDueJobs`, a sweep or a
retry does the extraction. It then sends the first 50,000 characters and the file name
to a model through `createModelHost` and the platform's Workers AI binding, and writes
a document-type label and, if empty, a description. The write names the version the
model read and is refused if the file has changed since. The model's answer is a
memoised step, so a pass the runtime cuts short is resumed by the sweeper without
paying twice. One run per file: a live run is joined, and a run follows a version that replaces
the one it read (or lands after it wrote) at once the first time, then a day apart, for
up to a week — so the version current when editing stops is the one described. A version the model has answered about, or found no
text in, is settled. Within a day of the file's last model call, a write still queues a
run, which waits until the day is up and then describes whatever version is current, so
autosaving costs two calls and then at most one a day, and the last version is still described. Each
run replaces what Document AI wrote last time (its label, and its description if nobody
edited it) rather than adding to it. Encrypted files (`.age`, `.locked`) are never sent. A run
that stopped short of the model (extraction missing or failed, access lost) settles
nothing. An empty "New →" starter queues nothing; its first real save does. People's own labels and descriptions are never replaced. Files with no text
layer are skipped. Links and mail addresses are stripped from what the model writes.
`DOCUMENT_AI_MODEL` overrides the default model. Each run's outcome is in its counters
and logged as `drive.document-ai.done`; usage lines as `drive.document-ai.usage`.

### Categories

A space's categories are chosen by a decision model, Clef 2, and not by the model that reads
(`src/sorting.ts`). It is asked one question per document, with the categories, what belongs in
each, and "none of these" as the options, and answers with a probability for each. A category is
given at 0.5 or more; below that the document is left without one. It is asked at the end of a
document's reading, and for a whole space by `POST /api/sort` (an owner), which is what to do after
the categories change. A person's choice always stands. `SORTING_AI_MODEL` overrides the model.

`POST /api/category-suggestions` finds categories a space could use: documents that were read and
fit none are put to the reading model by their tags and file names, never their text, and a
suggestion needs three of them. The answer is kept in the run that found it, so the same question is
paid for once. What an owner dismisses is in the space's settings (`refusedCategories`).

## Assistant

⌘K answers questions as well as finding files: type a question and pick *Ask the
assistant* (or press ⌘↵). `POST /api/assistant` takes the conversation (the worker keeps
no transcript) and runs a tool loop through `createModelHost` with two read-only tools,
`search_documents` and `read_document`. Both are the drive's own operations
(`drive/search`, `drive/get-file`, `drive/file-details`, `drive/file-text-excerpt`)
invoked through each space's stub for the principal the caller is THERE, across every
space the login can enter. So the model reaches exactly what the person could, and it
cannot write. The reply names the files the run read, and the palette opens them,
in another space by a page load. Answers render as plain text, since document text is
untrusted input to the model. Nothing is sent until someone asks. No `AI` binding
means a 503. `ASSISTANT_MODEL` overrides the default model; usage lines are logged as
`drive.assistant.usage`.

An assistant outside Canopy (Claude, over `/api/mcp`, `src/assistant-mcp.ts`) has more tools, and
writes only as its person may. `drive_read-text` gives a text file as it is and the extracted text
of anything else; `drive_save-text` changes a text file that is there, with the checks of the app's
own editor (`src/text-content.ts`), as a new version and never over one the caller has not seen.

## Live updates

`GET /api/live` is Substrat's WebSocket subscription for authenticated pages. The
worker resolves the selected space and principal through its normal session path;
the scope sends only file and folder invalidations that pass `drive:read` on the
changed entity. The browser re-reads the current view and syncs the event mirror
when a frame arrives. It also polls once a minute and on returning to a visible
tab, covering disconnected sockets, unsupported network paths, and changes that
cannot be pushed after a permission is revoked.

## Checking a connected folder

Opening a folder in a space connected to a source (a3doc, S3, Qonto) checks it against the
source without holding up the listing (`app/src/v2/documents/source-check.tsx`). `POST /api/source/folders/{folderId}/refresh` asks
`drive/request-folder-refresh`, which needs only read access to the folder and answers `fresh`
(checked within `SOURCE_FOLDER_REFRESH_MS`, default a minute), `joined` (a check is under way)
or `start`. Only `start` polls the source, through the platform's `syncConnections`, which
itself polls a binding at most once a minute. A connector with the folder-check capability
(`src/folder-checks.ts`: a3doc and S3) takes the request at the start of that sweep, reads just
the folder's own children, lands what changed like any sync, and records the outcome; for Qonto
the poll is its ordinary pass. Each outcome emits `drive.folder-checked`, so open pages get a
live frame. A failure is the folder's state ("Couldn't check a3doc: …"), never an error.

## Moving files and folders

Move opens a same-space destination picker for one item or a selection. Files and
folders can also be dragged onto folders. Self/descendant destinations are refused;
the server checks source and destination authority, and access follows the destination.
Name conflicts remain errors. Each move is atomic, while selections run sequentially;
after a partial failure, retry moves only the remaining items.

## Paged browsing

The drive and Move picker follow API continuation links for folders. File and Trash
listings also load more on demand, preserving rows on a failed page for retry.
An empty filtered Trash page does not end the walk while a continuation exists.
Live invalidation starts a fresh listing.

## Shared folders

Shared with me lists folders granted directly to the current principal in the selected
space. The kernel checks visibility; the projection only supplies discovery. Duplicate
grants produce one row, and renamed folders retain their identity. This view does not
aggregate other spaces or change the membership model: a member reads the whole space.

## WebDAV

`/dav/` serves the drive over WebDAV (RFC 4918, class 1 and 2) for Finder, File Explorer
and other clients. No page in Canopy makes app passwords at the moment, only the API below.

**Sign-in.** A client sends HTTP Basic with an app password; the user name is ignored.
A signed-in person creates up to 20 passwords, each named after a device or app, and
sees each secret once (`GET`/`POST /api/app-passwords`, `DELETE /api/app-passwords/:id`).
Only a SHA-256 hash is stored, in the tenant's identity DO, keyed by the login's OIDC
subject rather than a principal. Every request resolves that subject to a principal in
each space through the same `identity` rows as a browser session, so removing a member
from a space stops their password reaching it, and revoking a password stops it at once.

**Namespace.** It is rebuilt on every request:

- `/dav/` lists one collection per space the login can enter. Two spaces with the same
  name get their slug appended.
- `/dav/Shared with me/` lists folders granted directly to the login, in every space.
  If a space is called "Shared with me", the space keeps the name and this collection
  becomes "Shared with me (Canopy 1)".
- Each mount is named `<folder> — <space> [<key>]`. The key comes from the space and
  folder id, so a mount's URL survives a folder rename, and a withdrawn grant makes the
  URL answer 404.

**Access.** Every read and write is a scope operation or attachment call made as the
caller, so viewers can read but not write, and a folder grant allows writing only in
that folder's subtree.

**Methods and writes.**

| Method | What it does |
|---|---|
| `PUT` | Records a new version, up to 25 MB. |
| `DELETE` | Moves a file to Trash. A trashed file's name stays taken, so reusing it answers 409. |
| `MOVE` / `COPY` onto an existing file | Writes a new version of that file. |
| `MKCOL` | Creates a folder. |
| `PROPFIND` | Lists sizes and dates. |
| `LOCK` / `UNLOCK` | Return a token without enforcing a lock, because Finder mounts read-write only when it sees lock support. |

These answer 403 with a reason: deleting or copying a folder, and moving between spaces.
macOS `._*` and `.DS_Store` files are accepted and discarded. Hosted installs route
`/dav` and `/dav/*` to the worker through `runtimeNeeds.assets.runWorkerFirst`.

## Not yet wired

Connector-backed reads and any migration of existing canopy spaces. See
[`documentation/planning/scope-model-mapping.md`](../../documentation/planning/scope-model-mapping.md) §3.

Text edits use `PUT /api/files/:fileId/content?expectedVersion=:versionId`. The worker requires write access, stored text content, valid UTF-8, and at most 200,000 characters (800,000 bytes). The scope atomically refuses a stale expected version with 409, including writes that race during attachment upload. As with ordinary uploads, an attachment can remain unreferenced if recording its version fails. The editor must preserve the draft on conflict and reload before retrying.

The preview offers **Edit text** to writers of stored UTF-8 text, Markdown, JSON and XML when the complete body fits the preview limit. Saves create ordinary immutable versions and preserve drafts on failure. A conflicting edit must be copied or discarded before reloading the latest version; there is no live collaborative text editing in this editor.
