---
"@canopy/drive-vertical": minor
"@canopy/scope-drive": minor
---

Tasks read in sections — Overdue, Today, Upcoming, Later and No date — and what is not due to be seen yet waits folded away in Later as a count. A task shows a week before it is due (a setting of the space), or from its own "show from" date, which quick add reads too ("visa från 25/1", "show from Jan 25"). The next task of a repeat keeps the same lead, so next month's bill appears a week before it is due. A search box finds tasks in Later; the board leaves them out of To do until asked. New: `drive_tasks.show_from`, `drive_task_settings` (migration 0026), `showFrom` on `drive/create-task` and `drive/update-task`, and `drive/update-task-settings`.
