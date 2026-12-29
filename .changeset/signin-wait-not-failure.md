---
"@canopy/connector-a3docs": patch
"@canopy/drive-vertical": patch
---

A source that waits for a person's sign-in is no longer counted as a failing sync. The sweep ends without calling the source, the space still says it needs a new sign-in, and Sync now and folder checks say why they cannot run, and each folder of the space says that nothing new arrives until someone signs in. After a sign-in the next sync reads in full.
