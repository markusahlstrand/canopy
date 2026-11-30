---
"@canopy/scope-drive": minor
"@canopy/drive-vertical": minor
"@canopy/ui": patch
---

A space can keep more lists than its own, and shopping lists. Tasks gets a row of lists: "All tasks", each list with how much is open on it, and "New list". A to-do list holds tasks like the space's own; a shopping list holds things to buy. Ticking an item off a shopping list says it was bought, and the list learns from that: an item bought at a rhythm (toilet paper about once a month, milk every few days) comes back under "Time to buy again?" once that much time has about passed and it is not on the list already. A tap adds it; "not now" holds it back for about one of its rhythms, unless it is bought meanwhile. It needs two purchases to see a rhythm, and lets an item go quiet once it has been missing far longer than it ever was. Typing an item offers everything bought on the list before, and keeps the name it was bought under.

"All tasks", "Assigned to me", All spaces and the calendar stay about things to do: they read every to-do list and no shopping list. A task in "All tasks" says which list it is on, and its dialog can move it to another. Removing a list removes what is on it. The list you had open is remembered in the browser.

Migration 0025 adds `drive_task_lists`, `drive_tasks.list_id` and `drive_list_snoozes`. `drive/list-tasks` takes `listId` and answers `lists`; `drive/create-task` and `drive/update-task` take `listId`. New operations: `drive/create-task-list`, `drive/update-task-list`, `drive/delete-task-list`, `drive/list-suggestions` and `drive/snooze-suggestion`, so the assistant over MCP can keep the shopping list too.
