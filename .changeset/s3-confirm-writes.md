---
"@canopy/connector-s3": patch
"@canopy/drive-vertical": patch
---

Writes to S3 storage count only when the storage itself confirms them. A login page or proxy that answers "OK" in its place no longer reads as a finished upload, copy or delete, and a move deletes the original only once the copy is in the bucket. A move or upload is also tried again, rather than given up, when a tunnel in front of the storage is briefly down.
