# Storage & files

The current drive's primary records live inside a Substrat scope: one scope per space. A folder row has a parent edge and a path; a file row names its folder and current version; a version row names its content. No drive table needs a tenant or space ID because the scope is the boundary.

## File tree and versions

Folders are real rows, including the root and empty folders. Creating or moving a folder updates its parent relationship, which the permission checker uses to walk grants. A file can be renamed, moved, moved to Trash, and restored. A content upload creates a new version and points the file at it. The vertical can list version history; restore of a previous version, pinning, and retention pruning are still legacy features and are not exposed there.

The module defines these rows and operations in <code>packages/scope-drive</code>. The app's listing and preview are in <code>apps/drive-vertical</code>.

## Bytes

The vertical writes managed bytes through Substrat's attachment surface into a per-tenant blob store. The file row exists first so the attachment can bind to it. The host hashes and stores the bytes; <code>drive/record-version</code> then verifies the attachment row and records its size and MIME. A read resolves the current version and opens the attachment with the kernel's file permission gate. A file over 25 MB is stored as it arrives, up to 95 MB in Canopy and 50 MB where the space sends its files on. An assistant uploads with a link: <code>drive_create-upload-link</code> for one file, <code>drive_create-upload-folder-link</code> for many files in a folder and beneath it. In a space connected to its own S3-compatible bucket, a larger file goes from the browser straight to the bucket; [Large uploads to your own storage](storage-uploads-from-the-browser.md) is what the bucket's owner sets up for it.

The schema can describe an external version by key and etag, but the vertical has no connected-source byte reader yet. Legacy <code>@canopy/store</code> used content-addressed blobs with deduplication and reference counts. Those are facts about the old store, not guarantees of the current attachment path.

## Search and extraction

The drive indexes file names and descriptive metadata. The kernel extracts the text inside every uploaded version (text, HTML, Office and PDF) into its attachment text index. A file's text status for its current version is <code>pending</code>, <code>indexed</code>, <code>empty</code>, <code>unsupported</code> or <code>failed</code>, and no status means nothing has been queued. Search returns matching files under the caller's scope permissions.

Extraction runs after the upload response. If a file predates it, or that background work is lost, its content stays unindexed until the [durable backfill](https://github.com/markusahlstrand/canopy/issues/66) lands. Semantic search is [separate work](https://github.com/markusahlstrand/canopy/issues/57).

## Remaining migration

The old API and store still implement a shared-database drive, offline change feeds, retention, and connected-storage mechanisms. The vertical does not inherit those routes automatically. WebDAV has been ported to the vertical with its own app passwords ([#299](https://github.com/markusahlstrand/canopy/issues/299)); see the vertical's README. [S9](https://github.com/markusahlstrand/canopy/issues/48) extracts document capabilities into the scope model; [S10](https://github.com/markusahlstrand/canopy/issues/49) covers existing data and retirement of the old storage path.
