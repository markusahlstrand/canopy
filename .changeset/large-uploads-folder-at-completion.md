---
"@canopy/scope-drive": patch
"@canopy/drive-vertical": patch
"@canopy/connector-s3": patch
---

A large upload completes into the folder as it is at completion: a folder renamed, moved or deleted while a file is being sent, one whose visibility changed, or one the person may no longer add files to, refuses the upload at its next step with a clear message, and a finished file lands in the folder it was started in, found by its id. (A rename that reaches the storage in the seconds between the finish and the storage's completion is not caught: the next sync lists the object where its key now is.) Uploads kept in the browser to go on with are the signed-in person's own. Names with unseen characters are refused, the storage's sample for the platform's link check looks past folder markers, and while large uploads are not switched on, the browser says so. A setup page for the storage owner covers the key, CORS and a lifecycle rule for unfinished uploads.
