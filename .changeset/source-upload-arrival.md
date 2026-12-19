---
"@canopy/connector-s3": minor
"@canopy/scope-drive": minor
"@canopy/drive-vertical": minor
---

A file uploaded to a connected storage can be renamed, moved and deleted as soon as the storage has it, instead of after the next sync. Asked for during the upload, the change is kept, shown as waiting with a way to cancel it, and made when the file has arrived. If the upload fails, the change fails with it and says why.

An upload no longer stays on its way for ever. When nothing has been heard of it for 20 minutes it is shown as not confirmed, with Retry, also for files left that way by an earlier version. Retry makes no second copy and writes over nothing that is not this file's.

A storage behind a proxy that does not pass on header requests as they were signed now works. Canopy looks at the file another way, and no longer takes a refused check for a missing or unchanged file. One file that can't be checked no longer stops the sync of the rest.
