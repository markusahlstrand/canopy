---
"@canopy/connector-s3": patch
"@canopy/drive-vertical": patch
"@canopy/scope-drive": patch
---

Prepared, and switched off: in a space connected to its own storage, Canopy will remove its copy of a file outside the backup folders once the storage has given the same content back. Nothing is removed until files can be opened straight from the storage. Old copies and earlier versions are counted first and go only when someone who manages the space agrees. Search text, Memory, names, links and access stay.

The settings of such a space now say what is copied today: a file added in Canopy outside the backup folders keeps its copy for now, and so does a folder that is no longer backed up.
