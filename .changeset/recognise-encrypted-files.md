---
"@canopy/scope-drive": patch
"@canopy/drive-vertical": patch
---

Canopy recognises encrypted files, `.age` files as well as locked notes, and leaves them alone. An age file is known by its first bytes and stored as one, whatever it is called; a file that is not encrypted is refused under a name ending in `.age`. No text is taken from an encrypted file, none is found by a search and none is given to a model: a flow's question about one is answered at once, and Ask Canopy and other assistants say that it is encrypted. What is not encrypted is refused as its new version, and a rename keeps its ending. Downloads work as before, and so do locked notes.
