---
"@canopy/scope-drive": minor
"@canopy/drive-vertical": minor
---

Every space can now keep an address book of people and organisations, through the API and the assistant's tools. The screen for it comes in a later release.

A contact is a card with names, organisation, job title, emails, phones, addresses, websites, a birthday (with or without the year) and notes. Anyone who reads the space reads its contacts. Editors and owners can change them, and an edit made to an older copy is refused, so it never overwrites someone else's change. Cards are stored as JSContact (RFC 9553), so vCard and CardDAV import can be added later without changing how cards are stored.

A contact is also the person or organisation Memory already knows, under the same id. A new contact takes over the entity your documents already name, by one of its emails or else by its name. After that, a document with one of its emails lands on the contact, unless a tax id someone confirmed says it belongs to someone else. A renamed contact is still found by its old name. A merge always keeps the contact, and a contact can't be removed from Memory while its card exists.
