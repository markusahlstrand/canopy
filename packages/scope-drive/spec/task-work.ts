/**
 * Work that takes more than one go: a task's steps, what has happened to it, and what it is about.
 *
 * **Steps.** A task may hold an ordered checklist of steps. A step is a task of its own
 * (`drive_tasks`, JSCalendar `relatedTo: { <parent uid>: { relation: { parent: true } } }`) with
 * the task it belongs to as `parentId` and its place in the checklist as `position`. Steps go
 * one level deep: a step has no steps and never repeats. A step is on its parent's list.
 *
 * A step lives in its parent's checklist. When it has a due date or someone assigned of its own
 * it is also somebody's next thing to do on a day, so it is ALSO listed on its own — in the
 * sections, on the board and in the calendar — under its own date, saying which task it is a
 * step of (`listedOnItsOwn`). A step of a task that is finished is never listed on its own: the
 * task it belongs to is done with.
 *
 * Ticking off the last step does not tick off the task: the reader is offered to (`allStepsDone`).
 * A repeating task's steps are a checklist that starts over: ticking the task off adds the next
 * one with the same steps, none of them ticked, any of their own due dates moved as far as the
 * task's was. The task ticked off keeps its steps as they were, as the record of what was done.
 * Removing a task removes its steps.
 *
 * **Activity.** Every task keeps a log (`taskActivity`): what changed on it and who did it when,
 * and notes people wrote ("Ringde verkstaden, återkommer fredag"), each optionally with a file
 * attached. The log is written in the same change as what it records and is only ever added to:
 * a note taken back is a `note-removed` entry, and a link taken off is `link-removed`. That is
 * what lets a device keep the whole log by reading what came after the last entry it has
 * (`drive/task-activity`) and fold it (`foldActivity`). That the task was created is read from
 * the task itself, so tasks from before there was a log start with it too.
 *
 * **Links.** A task can be linked to what it is about (`taskLink`): a document of the space now,
 * and an email, a chat message, a calendar event or a contact later. The shape is the same for
 * every kind; `LINKABLE_KINDS` says which a caller may link today.
 *
 * **A document in a folder only the space's owners see** (#514) is not there for one who may not
 * see into it: no link, no `link-added` or `link-removed` in the log or the feed, no place in a
 * count, a page or `MAX_LINKS`, and `drive/unlink-task` does not find it. A note attached to one
 * is a note without a file. Their edits to the task leave the link as it is, and it shows as
 * before to whoever may see the folder. A link to a document the reader may not open for any
 * other reason is still there, as one they can't open (`readable: false`).
 */
import { z } from '@substrat-run/contracts';

/** The most steps one task holds. A checklist longer than this is a project. */
export const MAX_STEPS = 100;

/** What a task can be linked to. Only `LINKABLE_KINDS` can be linked so far. */
export const TASK_LINK_KINDS = ['file', 'email', 'message', 'event', 'contact'] as const;
export type TaskLinkKind = (typeof TASK_LINK_KINDS)[number];
export const LINKABLE_KINDS = ['file'] as const satisfies readonly TaskLinkKind[];
/** The most links one task keeps. */
export const MAX_LINKS = 100;

export const taskLink = z.object({
  id: z.string(),
  taskId: z.string(),
  kind: z.enum(TASK_LINK_KINDS),
  /** What is linked, by its id in its own kind: a file id for a document. Empty when not `readable`. */
  ref: z.string(),
  /** What it was called when it was linked, or what it is called now when the reader may see it. */
  title: z.string(),
  /**
   * False when the reader may not open what is linked: its title is not theirs to read either. A
   * document in a folder only the space's owners see is not linked at all for one who may not see it.
   */
  readable: z.boolean(),
  linkedBy: z.string(),
  linkedAt: z.string(),
});
export type TaskLink = z.infer<typeof taskLink>;

/** What a log entry records. */
export const TASK_ACTIVITY_KINDS = [
  'changed', 'note', 'note-removed', 'step-added', 'step-done', 'step-reopened', 'step-removed', 'steps-reordered', 'link-added', 'link-removed',
] as const;
export type TaskActivityKind = (typeof TASK_ACTIVITY_KINDS)[number];
/** Which of a task's fields a `changed` entry is about. */
export const TASK_CHANGED_FIELDS = ['title', 'status', 'due', 'assignee', 'show', 'list', 'repeat'] as const;
export type TaskChangedField = (typeof TASK_CHANGED_FIELDS)[number];

/**
 * One entry of a task's log. Which fields say something depends on `kind`:
 *
 *  - `changed`: `field`, and the value `from` and `to` (a status, a date, a principal, a list id,
 *    a lead time or show-from date, a repeat as `monthly/1`, a title; null for none).
 *  - `note`: `body`, and an attached file as `ref` and `title` (null when none).
 *  - `note-removed`: `refId` is the note taken back.
 *  - `step-*`: `refId` is the step, `title` what it was called.
 *  - `steps-reordered`: the checklist was put in a new order; `to` is the step ids in it, comma-separated.
 *  - `link-added`, `link-removed`: `refId` is the link, `linkKind` and `ref` what is linked, `title` its name.
 */
export const taskActivity = z.object({
  id: z.string(),
  taskId: z.string(),
  kind: z.enum(TASK_ACTIVITY_KINDS),
  actor: z.string(),
  at: z.string(),
  field: z.enum(TASK_CHANGED_FIELDS).nullable(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  refId: z.string().nullable(),
  linkKind: z.enum(TASK_LINK_KINDS).nullable(),
  ref: z.string().nullable(),
  title: z.string().nullable(),
  body: z.string().nullable(),
  /**
   * False when an attached or linked file is not the reader's to open: `ref` and `title` are then
   * empty. One in a folder only the space's owners see is not told of at all: its link has no
   * entries, and a note attached to it comes without the file.
   */
  readable: z.boolean(),
});
export type TaskActivity = z.infer<typeof taskActivity>;

export const noteBody = z.string().trim().min(1).max(10_000);
export const addTaskNoteInput = z.object({
  taskId: z.string(),
  body: noteBody,
  /** A document of the space to attach to the note. */
  fileId: z.string().min(1).max(100).optional(),
});
export const linkTaskInput = z.object({
  taskId: z.string(),
  kind: z.enum(LINKABLE_KINDS).default('file').describe('What is linked; only "file" (a document of this space) so far'),
  ref: z.string().min(1).max(200).describe('The id of what is linked: a file id for a document'),
});
export const reorderStepsInput = z.object({
  taskId: z.string().describe('The task whose steps are put in order'),
  order: z.array(z.string()).max(MAX_STEPS).describe('Every step of the task, by id, in the order they are to be in'),
});

/** Where the log stands: entries after `after`, oldest first. */
export const taskActivityPage = z.object({
  entries: z.array(taskActivity),
  /** The last entry read; pass it back as `after` for what comes next. */
  cursor: z.string().nullable(),
  hasMore: z.boolean(),
});

// ---------------------------------------------------------------------------------------------
// Rules both ends follow

/** What a rule about steps needs to know of a task. */
export interface StepLike {
  id: string; parentId: string | null; position: number | null;
  status: string; due: string | null; assignee: string | null;
}

const isDone = (status: string) => status === 'completed' || status === 'cancelled';

/** A step listed on its own as well as in its checklist: it has a date or a person of its own. */
export const listedOnItsOwn = (task: Pick<StepLike, 'parentId' | 'due' | 'assignee'>): boolean =>
  task.parentId === null || task.due !== null || task.assignee !== null;

/** Steps in checklist order: by position, then as added. */
export function inStepOrder<T extends Pick<StepLike, 'position' | 'id'>>(steps: readonly T[]): T[] {
  return [...steps].sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || a.id.localeCompare(b.id));
}

/** How far a task's checklist has come: steps done (a cancelled one counts as done with) of all. */
export function stepProgress(steps: readonly Pick<StepLike, 'status'>[]): { done: number; total: number } {
  return { done: steps.filter(step => isDone(step.status)).length, total: steps.length };
}

/** Every step is done with, and there is at least one: time to offer ticking off the task. */
export function allStepsDone(steps: readonly Pick<StepLike, 'status'>[]): boolean {
  const { done, total } = stepProgress(steps);
  return total > 0 && done === total;
}

/** Each task's steps, in order, by the task they belong to. */
export function stepsByParent<T extends StepLike>(steps: readonly T[]): Map<string, T[]> {
  const by = new Map<string, T[]>();
  for (const step of steps) {
    if (step.parentId === null) continue;
    const list = by.get(step.parentId);
    if (list) list.push(step); else by.set(step.parentId, [step]);
  }
  for (const [id, list] of by) by.set(id, inStepOrder(list));
  return by;
}

/** One task's log as it reads, and its links as they stand, from the entries a device holds. */
export interface FoldedTask { log: TaskActivity[]; links: TaskLink[] }

/**
 * Entries folded per task: notes taken back leave the log (their `note-removed` stays, so the log
 * says something was), and links are what was added and not taken off since. Entries are taken
 * in id order whatever order they come in, and one seen twice counts once.
 */
export function foldActivity(entries: readonly TaskActivity[]): Map<string, FoldedTask> {
  const seen = new Map<string, TaskActivity>();
  for (const entry of entries) seen.set(entry.id, entry);
  const ordered = [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
  const removedNotes = new Set(ordered.filter(e => e.kind === 'note-removed' && e.refId).map(e => e.refId!));
  const by = new Map<string, { log: TaskActivity[]; links: Map<string, TaskLink> }>();
  for (const entry of ordered) {
    let task = by.get(entry.taskId);
    if (!task) by.set(entry.taskId, task = { log: [], links: new Map() });
    if (entry.kind === 'note' && removedNotes.has(entry.id)) continue;
    task.log.push(entry);
    if (entry.kind === 'link-added' && entry.refId && entry.linkKind && entry.ref !== null) {
      task.links.set(entry.refId, {
        id: entry.refId, taskId: entry.taskId, kind: entry.linkKind, ref: entry.ref, title: entry.title ?? '',
        readable: entry.readable, linkedBy: entry.actor, linkedAt: entry.at,
      });
    } else if (entry.kind === 'link-removed' && entry.refId) {
      task.links.delete(entry.refId);
    }
  }
  return new Map([...by].map(([id, { log, links }]) => [id, { log, links: [...links.values()] }]));
}
