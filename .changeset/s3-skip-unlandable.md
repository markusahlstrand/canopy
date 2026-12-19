---
"@canopy/connector-s3": patch
"@canopy/drive-vertical": patch
---

One file that can't be updated no longer stops the sync of a space connected to S3 storage. The file is skipped and its folder says why, for example that another file in Canopy has its name. The rest of the space goes on, and the file is tried again by each sync. This also covers a space moved into one of its own subfolders, and a file that changed on the storage again while it was being read.

A download is now checked on every storage, also one that gives no ETag, so a login page or proxy page is never stored as a file's content. On such a storage, a version saved in Canopy also stays the current one after it has arrived.
