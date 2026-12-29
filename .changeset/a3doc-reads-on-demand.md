---
"@canopy/connector-a3docs": patch
"@canopy/scope-drive": patch
"@canopy/drive-vertical": patch
---

An a3doc space is no longer read in full or in part every 15 minutes. a3doc is read when a folder is opened, on Sync now, while a pass is unfinished or a file is on its way there, after a sign-in or a new connection, and once a day. "Last synced" shows the last real read. A sign-in is now followed by a full read, and a pending session renewal gets its two hours again after another failure. Other sources are unchanged.
