---
"@canopy/scope-drive": minor
"@canopy/drive-vertical": minor
---

A task can be assigned to a person, and Tasks can show every space at once. Pick who a task is for when you add it or when you open it; the list shows their name beside the task, and "Assigned to me" narrows it to yours. Assigning says who is expected to do it and nothing about who may: anyone who can edit the space can still tick the task off or hand it on. A task goes to someone the space knows by name, which is anyone who has signed in there; when a person is removed from a space, their tasks become unassigned.

With more than one space, Tasks gets a "This space / All spaces" switch. All spaces lists each space's tasks under its name, and adding a task there asks which space it goes in, starting from the one you are in and offering only spaces you can edit. The people you can assign to follow the space you pick, because a person is a different member in each space. A space that cannot be read just now is named rather than silently missing. The choice of switch is remembered in the browser.

`assignee` is a new column on `drive_tasks` (migration 0024) and a new field on `drive/create-task` and `drive/update-task`, so the assistant over MCP can assign too. `drive/list-tasks` and `drive/calendar` now also answer `me`, the caller's principal in the space. `GET /api/all-tasks` reads every space the login can enter, each as who the caller is there.
