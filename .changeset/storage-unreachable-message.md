---
"@canopy/drive-vertical": patch
---

When a storage address answers that it cannot reach what is behind it (HTTP 502, 504, 521, 522, 523 or 530, such as a Cloudflare tunnel with nothing on the other end), Canopy now says the storage cannot be reached and that the tunnel, or the NAS or server in front of it, is probably down. Before, it said the address "answered 530 without a reason". Changes are still kept and sent again as before.
