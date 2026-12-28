---
"@canopy/core": minor
"@canopy/scope-drive": minor
"@canopy/drive-vertical": minor
---

A viewer of your own can play video and sound of any size. With `"stream": true` in its manifest it is given an address to play from (`file.url`, `file.renew()`) instead of the file's bytes. Its frame may play from that one file and nowhere else. `examples/plugins/video-player` is one that takes the place of Canopy's own player.
