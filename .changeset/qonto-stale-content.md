---
"@canopy/connector-qonto": patch
"@canopy/connector-s3": patch
"@canopy/scope-drive": patch
"@canopy/drive-vertical": patch
---

A Qonto space no longer stops syncing with "stale source content: current version changed". A sync that failed part way kept what it had landed but forgot it had, so the next change to one of those items looked like a conflict, on every sync after that. The drive now tells the connector which version a file shows and whether the source wrote it, and takes the same bytes under another id as the same content. A version a person wrote is still never replaced. The S3 connector recovers the same way.

One Qonto item that can't land no longer stops the others: the sync carries on, the item's folder says what was not updated and why, and it is tried again once a day.
