---
"@canopy/connector-a3docs": patch
"@canopy/connector-qonto": patch
"@canopy/connector-s3": patch
"@canopy/scope-drive": patch
"@canopy/drive-vertical": patch
---

Each connector now says in one place, as plain data in its own package, what it takes from a space and what it can do there. The drive and the app read that instead of asking which connector it is. A source nobody has declared takes nothing, can do nothing and starts restricted. The app has one function for the question, `sourceAbilities(source)`.

What people see stays the same, except that a message about a source no longer names a3doc when the space is connected to another one.
