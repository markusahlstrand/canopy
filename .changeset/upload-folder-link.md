---
"@canopy/drive-vertical": minor
---

An assistant can upload many files with one link. `drive_create-upload-folder-link` answers an address and a token that take files into a folder and the folders beneath it, for 2 hours and up to a set number of files (500, or as many as 2,000 when asked). Folders on the way are made where missing. Each file goes through the same checks as before: the person must still be a member who may write there, the bytes must match the name, and a name that is taken returns the file that is there. The token is sent in a header, only its hash is kept, and the link can be ended early. a3doc spaces, where a document can't be deleted again, still take one link per document.

Upload links now take files up to 50 MB, which is what goes to a space's own storage in one piece; text and mail stay at 25 MB. Uploads also take .eml, .dwg, .ifc, .skp, .ppt, .rtf, .pages, .numbers, .key, .epub and .opus files.
