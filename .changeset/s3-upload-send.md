---
"@canopy/connector-s3": patch
"@canopy/scope-drive": patch
"@canopy/drive-vertical": patch
---

Files written in a space connected to S3 storage now reach the storage: uploads, online saves, WebDAV, a flow's copies and restored versions. Until now they stayed in Canopy, and an upload was shown as failed with a message about a3doc. Files uploaded since the space was connected are sent by the next sync.

A save never overwrites content on the storage that Canopy neither wrote nor copied, or a file that was changed on the storage since Canopy last saw it. It is refused instead and both versions are kept. The version written in Canopy also stays when the storage's file is deleted later, and Retry then sends it. This also holds after the space is connected to another folder of the same bucket; what was still on its way to the old folder is not sent to the new one. A failed send is shown on the file in the words of its own storage, with Retry.

A send asked not to replace anything stays that way when it is retried. A WebDAV copy to a free name, and a flow's copy, no longer write into a file someone else made there meanwhile.

Messages about saving a file no longer name a connector the space is not connected to.
