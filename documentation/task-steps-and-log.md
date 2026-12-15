# Tasks in several steps: steps, log and links

Some tasks take more than one go: fixing the car is calling the garage, booking a time, paying
the invoice and picking it up. A task can now hold **steps**, keeps a **log** of what has
happened to it, and can be **linked** to the documents it is about.

The rules live in `packages/scope-drive/spec/task-work.ts`, shared by the server and the app.

## Steps

A step is a task of its own with the task it belongs to as its parent (JSCalendar `relatedTo`
with relation `parent`) and its place in the checklist. Steps go one level deep: a step has no
steps and never repeats. A step is on its task's list and in its task's project (`spec/projects.ts`);
moving the task to another list or project moves its steps, and a step is never a milestone. A
project's counts are of its tasks: a step counts in its task, not on its own. A thing to buy (an
item on a shopping list) has no steps: a task with steps cannot be moved onto a shopping list, and
a list whose tasks have steps cannot be turned into one, until the steps are gone.

In the task's dialog the steps are a checklist: tick, add, reorder (up/down) and remove them in
place. The quick-add words for a date and a person work when adding a step too ("Ring garaget
fredag +Anna"); anything else a step does not have (a time, a repeat, a list) stays in its title. The row and
the board card of a task with steps show how far it has come (`2/5`).

**Where a step shows.** A step lives in its task's checklist. If it also has a **due date or a
person** of its own, it is somebody's next thing to do on a day, so it is *also* listed on its
own — in the sections, on the board and in the calendar — under its own date, with
`↳ Fix the car` under its title so it is not mistaken for a task of its own. A step without
either is never listed on its own. A step of a task that is finished is never listed on its own.

**All steps done.** Ticking the last step does not tick the task: the dialog says "Every step is
done" and offers **Complete task**. Leaving it open is a valid choice (there may be more to do).

**Repeating tasks.** A repeating task's steps are a checklist that starts over. Ticking the task
off adds the next one with the same steps, none ticked, each with its person, and any date of its
own (due date or day to show from) moved as far as the task's due date moved. The task ticked off
keeps its steps as they were: the record of what was done that time. Opening a task again before
anyone touched the next one takes the next one back with its steps; once anything was done to it
(a step ticked, changed, added or removed, the steps reordered, a note or a link), it stays.

**Deleting.** Removing a task removes its steps. Removing a step is written in its task's log.

## The log

Every task has a log in its dialog, oldest first, under "Activity":

- **What changed, by whom, when:** title, status, due date, assignee, when it shows, list and
  repeat; steps added, ticked off, opened again, removed and put in a new order; documents
  linked and unlinked. A change that comes with another is logged too: a step's list when its
  task is moved, and a task's person when they are removed from the space.
  That the task was created is read from the task itself, so tasks from before the log have it.
- **Notes** people write ("Ringde verkstaden, återkommer fredag"), optionally with a document
  attached. A note is taken back only by whoever wrote it; the log then says a note was taken back.

The log is its own table (`drive_task_activity`, migration 0029), written in the same operation
as the change it records. It is not read from the event outbox: task operations emit no events,
and the outbox is a transport buffer the kernel empties 90 days after delivery, which a task
running for months would outlive. Task file comments could not be reused either: they belong to
a file and take their permission from it.

The log is only ever added to, so a device keeps it by asking for what came after its last entry
(`drive/task-activity`, a cursor feed like `drive/changes`). The app does this with every read of
the list, keeps it in the same on-device copy as the tasks (IndexedDB), and folds it per task
(`foldActivity`), so every task's log and links read **offline** too, not only the ones opened
before. Writing a note or a link needs the server.

## Links

A task can be linked to what it is about. The shape is the same for every kind from the start —
`{ kind: 'file' | 'email' | 'message' | 'event' | 'contact', ref, title, linkedBy, linkedAt }` —
and only `file` (a document of the space) can be linked today. Linking is done from the task
("Link document", which searches the space) or from a document's details ("Link to task"). Both
sides show the link, and the task's log records it. Linking one document twice is one link.

Tasks are the space's; a document is its folder's. A link to a document the reader may not open
says there is one and nothing more ("A document you can't open"), its name included. Linking a
document, or attaching it to a note, needs reading it.

## For assistants (MCP)

- `drive_create-task` with `parentId` adds a step; `drive_update-task` ticks and edits one.
- `drive_get-task`: a task with its steps, links and log; a long log comes in pages
  (`hasMoreActivity`, read on with `activityAfter: activityCursor`).
- `drive_reorder-steps`: put the steps in a new order, naming every one.
- `drive_add-task-note`, `drive_delete-task-note`: write in (or take back from) the log.
- `drive_link-task`, `drive_unlink-task`, `drive_file-tasks`: links, from either side.
- `drive_task-activity`: every task's log after a cursor.

## Later slices

- Linking **email and chat messages** to a task (inbound email: canopy #357 / substrat#2611).
- A flows action "**link to task / create task from document**".
- **AI-suggested next actions** (for example "draft an email to the garage") through the planned
  proposals inbox.
- Uploading a new file straight into a note (today a note attaches a document already in the space).
- Opening a task from a document's details (today the details list and unlink them).
- Moving an existing task under another as a step.
