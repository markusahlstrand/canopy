---
"@canopy/connector-a3docs": minor
"@canopy/scope-drive": minor
"@canopy/drive-vertical": minor
---

A space connected to a3doc works with a3doc's mandatory MFA. "Sign in again" in the space's source settings opens a3doc's own page for the emailed code and finishes with the address that page ends on; creating a space on an a3doc folder takes the same step. The connector then keeps that session, renewing it the way a3doc's web app does, at most once for each ended session, and keeps renewed tokens encrypted.

When a3doc will only accept a person (MFA wanted, login refused, session ended), the space and its settings say so, and Canopy stops calling a3doc until someone signs in again. Files sent to a3doc meanwhile show "Waiting for sign-in", use up no tries, and go by themselves, once each, after the sign-in. That includes files that had already failed because of it. Logins without MFA keep working. One saved before this release signs in on every sync until it is connected again, because its session is no longer kept unencrypted.

An upload a3doc never answered is not sent again until it can no longer arrive, also when the platform repeats the request by itself, so a late arrival is not filed twice.

An a3doc sync that failed after landing a document no longer blocks that document's next change.
