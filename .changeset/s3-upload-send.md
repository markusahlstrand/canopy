---
"@canopy/scope-drive": patch
"@canopy/drive-vertical": patch
---

Files written in a space connected to S3 storage now reach the storage: uploads, online saves, WebDAV, a flow's copies and restored versions. Until now they stayed in Canopy, and an upload was shown as failed with a message about a3doc. Files uploaded since the space was connected are sent by the next sync.

A file on the storage that Canopy has not listed yet is never overwritten, and neither is one whose content Canopy does not hold when a flow, the assistant, "New" or WebDAV writes by that name. This also holds after the space is connected to another folder of the same bucket; what was still on its way to the old folder is not sent to the new one. A failed send is shown on the file in the words of its own storage, with Retry.

Messages about saving a file no longer name a connector the space is not connected to.
