---
"@canopy/drive-vertical": patch
---

The assistant's uploads and upload links take any type of file, as the app already did: archives, code, SVG, CNC and CAD files, certificates. A file that isn't of a type Canopy knows, or whose bytes are not what its extension says, is stored as plain bytes, which a browser saves and never runs. An a3doc space still takes only the known types, since a document there can't be deleted again.
