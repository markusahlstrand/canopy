---
"@canopy/connector-s3": patch
"@canopy/drive-vertical": patch
---

Connecting S3 storage now says what is wrong. An address Canopy may not connect to yet, an answer from a proxy or tunnel in front of the storage, a wrong key, a missing bucket and a wrong region each get their own message, and only the storage's own refusal counts against the key. A file is no longer taken for deleted because something in front of the storage answered "not found".

`s3.ahlstrand.es` is added to the hosts the app may call. It is a temporary entry, to be removed when https://github.com/substrat-run/substrat/issues/4846 ships.
