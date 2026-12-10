---
"@canopy/drive-vertical": minor
"@canopy/scope-drive": minor
---

Tasks read in sections — Overdue, Today, Upcoming, Later and No date — and what is not due to be seen yet waits folded away in Later as a count. Each task can say how long before it is due it shows ("Pay invoice" 3 days before, "Book the car inspection" 2 weeks before, or Always); without one it follows the space's setting (a week). A lead time is relative, so every occurrence of a repeat shows as long before its own due date. A one-off can name the day it shows instead. Quick add reads both ("visa 3 dagar innan", "show 2 weeks before", "visa alltid", "visa från 25/1"). A search box finds tasks in Later; the board leaves them out of To do until asked. New: `drive_tasks.show_from` and `drive_task_settings` (migration 0026), `drive_tasks.show_before` (0027), `showBefore` and `showFrom` on `drive/create-task` and `drive/update-task`, and `drive/update-task-settings`.
