---
"@canopy/drive-vertical": patch
---

An a3doc space keeps syncing when one file can't be updated. If a3doc edits a file you sent with this release before its first sync, Canopy makes the newer version current when it can match the document to your send and the version you sent is still current. The sent version stays in the file's history.

Files sent before this release lack the record needed for that first-sync update. When Canopy can't match the document to your send, or someone has changed the current version in Canopy, it keeps the current version and shows a warning on the folder.
