---
"@canopy/drive-vertical": minor
---

A file kept in Canopy may now be up to 95 MB, from 25 MB, in the app and through an upload link from an assistant. Where a space sends its files on to a storage or source of its own, a file that goes through Canopy may be up to 50 MB; in an S3 space the app still sends larger ones straight there. A large file is stored as it arrives and never held in memory. The rest of the limit is Cloudflare's, which takes no request over 100 MB.
