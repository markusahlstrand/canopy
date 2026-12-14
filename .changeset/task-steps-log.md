---
"@canopy/drive-vertical": minor
"@canopy/scope-drive": minor
"@canopy/ui": patch
---

Tasks in several steps. A task can hold an ordered checklist of steps (each a task with `parentId`, JSCalendar `relatedTo` parent), shown with its progress (`2/5`) on the row and the board; a step with its own due date or person is also listed on its own under its date, marked with the task it belongs to. When every step is done the task offers to be completed. A repeating task's steps start over on the next one. Every task keeps a log of what changed, who did it and when, and notes people write (optionally with a document attached), readable offline. Documents can be linked to a task from the task or from the document's details. New: `drive_tasks.parent_id`/`position`, `drive_task_activity` and `drive_task_links` (migration 0029); `parentId` on `drive/create-task`; `steps` on `drive/list-tasks`; operations `drive/get-task`, `drive/reorder-steps`, `drive/add-task-note`, `drive/delete-task-note`, `drive/link-task`, `drive/unlink-task`, `drive/file-tasks` and `drive/task-activity`. See `documentation/task-steps-and-log.md`.
