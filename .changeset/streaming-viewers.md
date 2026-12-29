---
"@canopy/core": minor
"@canopy/scope-drive": minor
"@canopy/drive-vertical": minor
---

A viewer of your own can play video and sound of any size. With `"stream": true` in its manifest it is given an address to play from (`file.url`, `file.renew()`) instead of the file's bytes, also for a file that is only in the space's own storage. Its frame may play from that one file and nowhere else. A film stored in many small pieces stays with Canopy's own player. `examples/plugins/video-player` is one that takes the place of Canopy's own.
