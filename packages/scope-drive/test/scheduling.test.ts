import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteScopeHost } from '@substrat-run/adapter-sqlite';
import { platformActorId, principalId, scopeId, tenantId } from '@substrat-run/contracts';
import { ulid } from '@substrat-run/kernel';
import { driveManifest, driveModule, DRIVE_PERM, ROOT_FOLDER_ID } from '../src/index.js';
import { ROLES } from '../src/provision.js';
import {
  eventTimesProblem, leadDays, leadOf, nextDue, nextShowBefore, taskSection, type CalendarEvent, type Task, type TaskSettings, type UpdatedTask,
} from '../spec/model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'scheduling-')); dirs.push(dir);
  const host = new SqliteScopeHost({ dir }); host.registerModule(driveModule);
  const staff = platformActorId.parse(ulid()), t = tenantId.parse(ulid()), s = scopeId.parse(ulid());
  await host.admin.createTenant(staff, { id: t, slug: 'home', name: 'Home' });
  await host.admin.grantEntitlement(staff, t, driveManifest.entitlementKey as string);
  await host.provisionScope(staff, { tenantId: t, scopeId: s, vertical: 'drive' });
  await host.admin.activateScope(staff, t, s);
  for (const role of ROLES) await host.admin.defineRole(staff, t, role);
  const as = async (roleKey: string) => {
    const who = principalId.parse(ulid());
    await host.admin.assignRole(staff, { principalId: who, roleKey, node: { tenantId: t, scopeId: s } });
    return { id: who, scope: await host.getScope(who, t, s) };
  };
  const owner = await as('owner'), editor = await as('editor'), member = await as('member');
  // Writes one folder and nothing else: a share does not reach the space's list.
  const folder = await owner.scope.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Shared' });
  const narrowId = principalId.parse(ulid());
  for (const permission of [DRIVE_PERM.read, DRIVE_PERM.write]) {
    await host.admin.grant(staff, { principalId: narrowId, permission, node: { tenantId: t, scopeId: s },
      entity: { entityType: 'folder', entityId: folder.id }, grantedBy: owner.id });
  }
  const narrow = { id: narrowId, scope: await host.getScope(narrowId, t, s) };
  return { owner, editor, member, narrow };
}

type Scope = Awaited<ReturnType<typeof world>>['owner']['scope'];
const createTask = (scope: Scope, input: Record<string, unknown>) => scope.invoke<Task>('drive/create-task', input);
const listTasks = (scope: Scope, show?: 'open' | 'all') =>
  scope.invoke<{ tasks: Task[]; canWrite: boolean; me: string }>('drive/list-tasks', show ? { show } : {});
const createEvent = (scope: Scope, input: Record<string, unknown>) => scope.invoke<CalendarEvent>('drive/create-event', input);
const calendar = (scope: Scope, from: string, to: string) =>
  scope.invoke<{ events: CalendarEvent[]; tasks: Task[]; canWrite: boolean; me: string }>('drive/calendar', { from, to });

describe('tasks', () => {
  it('lists open tasks soonest due first, undated last, and finished ones only when asked', async () => {
    const w = await world();
    await createTask(w.owner.scope, { title: 'Someday' });
    await createTask(w.owner.scope, { title: 'Later', due: '2026-12-20' });
    await createTask(w.owner.scope, { title: 'Soon', due: '2026-12-01' });
    const done = await createTask(w.owner.scope, { title: 'Done already', status: 'completed' });
    expect(done).toMatchObject({ status: 'completed', completedBy: w.owner.id });
    expect(done.completedAt).not.toBeNull();

    expect((await listTasks(w.owner.scope)).tasks.map(task => task.title)).toEqual(['Soon', 'Later', 'Someday']);
    expect((await listTasks(w.owner.scope, 'all')).tasks.map(task => task.title)).toEqual(['Soon', 'Later', 'Someday', 'Done already']);
  });

  it('records who ticked a task off, and forgets it when the task is opened again', async () => {
    const w = await world();
    const task = await createTask(w.owner.scope, { title: 'Buy milk' });
    expect(task).toMatchObject({ status: 'needs-action', completedAt: null, completedBy: null, revision: 1, createdBy: w.owner.id });

    const ticked = await w.editor.scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: 1, status: 'completed' });
    expect(ticked).toMatchObject({ status: 'completed', completedBy: w.editor.id, updatedBy: w.editor.id, revision: 2 });
    // A later edit of a finished task keeps who finished it.
    const renamed = await w.owner.scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: 2, title: 'Buy oat milk' });
    expect(renamed).toMatchObject({ title: 'Buy oat milk', completedBy: w.editor.id, completedAt: ticked.completedAt, revision: 3 });

    const reopened = await w.owner.scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: 3, status: 'needs-action' });
    expect(reopened).toMatchObject({ status: 'needs-action', completedAt: null, completedBy: null });
  });

  it('refuses a change made against a revision someone else already moved past', async () => {
    const w = await world();
    const task = await createTask(w.owner.scope, { title: 'Book dentist', due: '2026-12-03' });
    await w.editor.scope.invoke('drive/update-task', { taskId: task.id, revision: 1, due: '2026-12-04' });
    await expect(w.owner.scope.invoke('drive/update-task', { taskId: task.id, revision: 1, title: 'Book the dentist' }))
      .rejects.toThrow('changed since it was read');
    // Clearing a date is a change, not an absence.
    const cleared = await w.owner.scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: 2, due: null });
    expect(cleared.due).toBeNull();
  });

  it('removes a task from every read, and refuses to touch it after', async () => {
    const w = await world();
    const task = await createTask(w.owner.scope, { title: 'Gone', due: '2026-12-02' });
    await w.owner.scope.invoke('drive/delete-task', { taskId: task.id });
    expect((await listTasks(w.owner.scope, 'all')).tasks).toEqual([]);
    expect((await calendar(w.owner.scope, '2026-12-01', '2026-12-31')).tasks).toEqual([]);
    await expect(w.owner.scope.invoke('drive/update-task', { taskId: task.id, revision: 2, title: 'Back' })).rejects.toThrow('task not found');
    await expect(w.owner.scope.invoke('drive/delete-task', { taskId: task.id })).rejects.toThrow('task not found');
  });

  it('lets a member read the list but not write it, and a folder share reaches neither', async () => {
    const w = await world();
    const task = await createTask(w.owner.scope, { title: 'Water plants' });
    const read = await listTasks(w.member.scope);
    expect(read.tasks.map(t => t.title)).toEqual(['Water plants']);
    expect(read.canWrite).toBe(false);
    expect((await listTasks(w.editor.scope)).canWrite).toBe(true);

    await expect(createTask(w.member.scope, { title: 'Nope' })).rejects.toThrow();
    await expect(w.member.scope.invoke('drive/update-task', { taskId: task.id, revision: 1, status: 'completed' })).rejects.toThrow();
    await expect(w.member.scope.invoke('drive/delete-task', { taskId: task.id })).rejects.toThrow();

    await expect(listTasks(w.narrow.scope)).rejects.toThrow();
    await expect(createTask(w.narrow.scope, { title: 'Nope' })).rejects.toThrow();
  });

  it('assigns a task to a person of the space, hands it on, and takes it back', async () => {
    const w = await world();
    // The space knows someone once they have signed in here.
    await w.editor.scope.invoke('drive/record-person', { name: 'Edda', email: 'edda@example.com' });
    const task = await createTask(w.owner.scope, { title: 'File the VAT return', assignee: w.editor.id });
    expect(task.assignee).toBe(w.editor.id);
    expect((await createTask(w.owner.scope, { title: 'Anyone’s' })).assignee).toBeNull();

    // Each reader is told who they are here, so a list can say which tasks are theirs.
    const read = await listTasks(w.editor.scope);
    expect(read.me).toBe(w.editor.id);
    expect(read.tasks.filter(t => t.assignee === read.me).map(t => t.title)).toEqual(['File the VAT return']);
    expect((await calendar(w.member.scope, '2026-12-01', '2026-12-31')).me).toBe(w.member.id);

    // Assigning to yourself needs no roster row; an edit that leaves the assignment alone keeps it.
    const mine = await w.owner.scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: 1, assignee: w.owner.id });
    expect(mine).toMatchObject({ assignee: w.owner.id, revision: 2 });
    const renamed = await w.editor.scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: 2, title: 'File VAT' });
    expect(renamed.assignee).toBe(w.owner.id);
    const free = await w.editor.scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: 3, assignee: null });
    expect(free.assignee).toBeNull();
  });

  it('refuses to assign a task to someone the space does not know', async () => {
    const w = await world();
    const stranger = principalId.parse(ulid());
    await expect(createTask(w.owner.scope, { title: 'Nope', assignee: stranger })).rejects.toThrow('someone in this space');
    const task = await createTask(w.owner.scope, { title: 'Water plants' });
    await expect(w.owner.scope.invoke('drive/update-task', { taskId: task.id, revision: 1, assignee: stranger })).rejects.toThrow('someone in this space');
    // A member who has not signed in yet is not on the roster either.
    await expect(w.owner.scope.invoke('drive/update-task', { taskId: task.id, revision: 1, assignee: w.member.id })).rejects.toThrow('someone in this space');
    // Once they have, they can be: also when their issuer says neither name nor address, as in a share.
    await w.member.scope.invoke('drive/record-person', {});
    const given = await w.owner.scope.invoke<Task>('drive/update-task', { taskId: task.id, revision: 1, assignee: w.member.id });
    expect(given.assignee).toBe(w.member.id);
  });

  it('leaves a person’s tasks unassigned when they are removed from the space', async () => {
    const w = await world();
    await w.editor.scope.invoke('drive/record-person', { name: 'Edda' });
    const theirs = await createTask(w.owner.scope, { title: 'Theirs', assignee: w.editor.id });
    const own = await createTask(w.owner.scope, { title: 'Mine', assignee: w.owner.id });
    await w.owner.scope.invoke('drive/forget-person', { principal: w.editor.id });

    const tasks = (await listTasks(w.owner.scope)).tasks;
    expect(tasks.find(t => t.id === theirs.id)).toMatchObject({ assignee: null, revision: 2, updatedBy: w.owner.id });
    expect(tasks.find(t => t.id === own.id)).toMatchObject({ assignee: w.owner.id, revision: 1 });
  });

  it('keeps a repeating task with whoever it was assigned to', async () => {
    const w = await world();
    await w.editor.scope.invoke('drive/record-person', { name: 'Edda' });
    const task = await createTask(w.owner.scope, { title: 'Bins out', due: '2026-12-03', recurrence: { frequency: 'weekly' }, assignee: w.editor.id });
    // Whoever ticks it off, the next one is still theirs.
    const done = await w.owner.scope.invoke<Task & { next: Task | null }>('drive/update-task', { taskId: task.id, revision: 1, status: 'completed' });
    expect(done.next).toMatchObject({ due: '2026-12-10', assignee: w.editor.id, status: 'needs-action' });
    expect((await listTasks(w.editor.scope)).tasks.map(t => [t.due, t.assignee])).toEqual([['2026-12-10', w.editor.id]]);
  });

  it('refuses an empty title and a date that does not exist', async () => {
    const w = await world();
    for (const input of [{ title: '  ' }, { title: 'x'.repeat(501) }, { title: 'Bad date', due: '2026-02-30' }, { title: 'Bad date', due: '1 Dec' }]) {
      await expect(createTask(w.owner.scope, input)).rejects.toThrow();
    }
  });
});

describe('repeating tasks', () => {
  const update = (scope: Scope, task: Pick<Task, 'id' | 'revision'>, change: Record<string, unknown>) =>
    scope.invoke<UpdatedTask>('drive/update-task', { taskId: task.id, revision: task.revision, ...change });
  const tick = (scope: Scope, task: Pick<Task, 'id' | 'revision'>) => update(scope, task, { status: 'completed' });
  const reopen = (scope: Scope, task: Pick<Task, 'id' | 'revision'>) => update(scope, task, { status: 'needs-action' });
  const titlesDue = async (scope: Scope) => (await listTasks(scope)).tasks.map(t => [t.title, t.due]);

  it('adds the next one when ticked off, and keeps the finished one as the record', async () => {
    const w = await world();
    const task = await createTask(w.owner.scope, { title: 'Water plants', notes: 'All of them', due: '2026-12-01', recurrence: { frequency: 'weekly' } });
    expect(task).toMatchObject({ recurrence: { frequency: 'weekly', interval: 1 }, nextTaskId: null });

    const done = await tick(w.editor.scope, task);
    expect(done).toMatchObject({ status: 'completed', completedBy: w.editor.id, nextTaskId: done.next!.id, withdrawnTaskId: null });
    expect(done.next).toMatchObject({
      title: 'Water plants', notes: 'All of them', due: '2026-12-08', status: 'needs-action',
      recurrence: { frequency: 'weekly', interval: 1 }, nextTaskId: null, completedAt: null, completedBy: null, revision: 1,
    });
    expect(await titlesDue(w.owner.scope)).toEqual([['Water plants', '2026-12-08']]);
    expect((await listTasks(w.owner.scope, 'all')).tasks.map(t => t.status)).toEqual(['needs-action', 'completed']);

    // Editing the finished one adds nothing more.
    const renamed = await update(w.owner.scope, done, { title: 'Watered plants' });
    expect(renamed.next).toBeNull();
    expect((await listTasks(w.owner.scope)).tasks).toHaveLength(1);
  });

  it('counts from the date it had, however late it is ticked off', async () => {
    const w = await world();
    const task = await createTask(w.owner.scope, { title: 'Send invoices', due: '2020-01-15', recurrence: { frequency: 'monthly' } });
    expect((await tick(w.owner.scope, task)).next!.due).toBe('2020-02-15');
  });

  it('keeps the day of the month across short months', async () => {
    const w = await world();
    let task: Task = await createTask(w.owner.scope, { title: 'Pay rent', due: '2027-01-31', recurrence: { frequency: 'monthly' } });
    const dates: (string | null)[] = [];
    for (let i = 0; i < 3; i++) {
      task = (await tick(w.owner.scope, task)).next!;
      dates.push(task.due);
      // A rename, with the date sent back as it was, is not a new day to keep.
      task = await update(w.owner.scope, task, { title: `Pay rent ${i}`, due: task.due, recurrence: task.recurrence });
    }
    expect(dates).toEqual(['2027-02-28', '2027-03-31', '2027-04-30']);
    // A new date is.
    const moved = await update(w.owner.scope, task, { due: '2027-05-05' });
    expect((await tick(w.owner.scope, moved)).next!.due).toBe('2027-06-05');
  });

  it('takes the next one back when an untouched tick is undone', async () => {
    const w = await world();
    const task = await createTask(w.owner.scope, { title: 'Bins out', due: '2026-12-03', recurrence: { frequency: 'weekly', interval: 2 } });
    const done = await tick(w.owner.scope, task);
    const undone = await reopen(w.owner.scope, done);
    expect(undone).toMatchObject({ withdrawnTaskId: done.next!.id, nextTaskId: null, next: null, recurrence: { frequency: 'weekly', interval: 2 } });
    expect(await titlesDue(w.owner.scope)).toEqual([['Bins out', '2026-12-03']]);
    // Ticking again adds exactly one.
    expect((await tick(w.owner.scope, undone)).next!.due).toBe('2026-12-17');
    expect(await titlesDue(w.owner.scope)).toEqual([['Bins out', '2026-12-17']]);
  });

  it('leaves the repeat with the next one once someone has changed it', async () => {
    const w = await world();
    const task = await createTask(w.owner.scope, { title: 'Backup', due: '2026-12-01', recurrence: { frequency: 'daily' } });
    const done = await tick(w.owner.scope, task);
    await update(w.editor.scope, done.next!, { title: 'Backup to the NAS' });
    const undone = await reopen(w.owner.scope, done);
    expect(undone).toMatchObject({ recurrence: null, nextTaskId: null, withdrawnTaskId: null });
    expect((await tick(w.owner.scope, undone)).next).toBeNull();
    expect(await titlesDue(w.owner.scope)).toEqual([['Backup to the NAS', '2026-12-02']]);
  });

  it('keeps one repeat when a reopen sends the old one back after the next has changed', async () => {
    const w = await world();
    const recurrence = { frequency: 'daily', interval: 1 };
    const task = await createTask(w.owner.scope, { title: 'Backup', due: '2026-12-01', recurrence });
    const done = await tick(w.owner.scope, task);
    await update(w.editor.scope, done.next!, { title: 'Backup to the NAS' });
    const undone = await update(w.owner.scope, done, { status: 'needs-action', recurrence });
    expect(undone).toMatchObject({ recurrence: null, nextTaskId: null });
    expect((await tick(w.owner.scope, undone)).next).toBeNull();
    expect((await listTasks(w.owner.scope)).tasks.map(t => t.title)).toEqual(['Backup to the NAS']);
  });

  it('stops when the repeat is removed or the open task is deleted', async () => {
    const w = await world();
    const stopped = await createTask(w.owner.scope, { title: 'Stretch', due: '2026-12-01', recurrence: { frequency: 'daily' } });
    const once = await update(w.owner.scope, stopped, { recurrence: null });
    expect(once.recurrence).toBeNull();
    expect((await tick(w.owner.scope, once)).next).toBeNull();

    const gone = await createTask(w.owner.scope, { title: 'Newsletter', due: '2026-12-01', recurrence: { frequency: 'monthly' } });
    const next = (await tick(w.owner.scope, gone)).next!;
    await w.owner.scope.invoke('drive/delete-task', { taskId: next.id });
    expect((await listTasks(w.owner.scope)).tasks).toEqual([]);
  });

  it('can be set on a task that did not repeat', async () => {
    const w = await world();
    const task = await createTask(w.owner.scope, { title: 'Check smoke alarm', due: '2026-12-31' });
    const repeating = await update(w.owner.scope, task, { recurrence: { frequency: 'yearly' } });
    expect((await tick(w.owner.scope, repeating)).next!.due).toBe('2027-12-31');
  });

  it('needs a due date, and an interval that makes sense', async () => {
    const w = await world();
    for (const input of [
      { recurrence: { frequency: 'weekly' } },
      { due: '2026-12-01', recurrence: { frequency: 'hourly' } },
      { due: '2026-12-01', recurrence: { frequency: 'weekly', interval: 0 } },
      { due: '2026-12-01', recurrence: { frequency: 'weekly', interval: 100 } },
      { due: '2026-12-01', recurrence: { frequency: 'weekly', interval: 1.5 } },
    ]) await expect(createTask(w.owner.scope, { title: 'Bad', ...input })).rejects.toThrow();
    const task = await createTask(w.owner.scope, { title: 'Weekly', due: '2026-12-01', recurrence: { frequency: 'weekly' } });
    await expect(update(w.owner.scope, task, { due: null })).rejects.toThrow('needs a due date');
    // Clearing both together is a task done once, whenever.
    expect(await update(w.owner.scope, task, { due: null, recurrence: null })).toMatchObject({ due: null, recurrence: null });
  });

  it('shows the next one on the calendar', async () => {
    const w = await world();
    const task = await createTask(w.owner.scope, { title: 'Report', due: '2026-12-10', recurrence: { frequency: 'weekly' } });
    await tick(w.owner.scope, task);
    expect((await calendar(w.owner.scope, '2026-12-01', '2027-01-01')).tasks.map(t => t.due)).toEqual(['2026-12-17']);
  });
});

describe('nextDue', () => {
  it('steps by days, weeks, months and years', () => {
    expect(nextDue('2026-12-31', 'daily', 1, '2026-12-31')).toBe('2027-01-01');
    expect(nextDue('2026-12-28', 'weekly', 1, '2026-12-28')).toBe('2027-01-04');
    expect(nextDue('2026-11-15', 'monthly', 3, '2026-11-15')).toBe('2027-02-15');
    expect(nextDue('2028-02-29', 'yearly', 1, '2028-02-29')).toBe('2029-02-28');
    expect(nextDue('2031-02-28', 'yearly', 1, '2028-02-29')).toBe('2032-02-29');
  });

  it('keeps four digits for the early years a date can name', () => {
    expect(nextDue('0100-01-15', 'monthly', 1, '0100-01-15')).toBe('0100-02-15');
    expect(nextDue('0999-12-31', 'yearly', 1, '0999-12-31')).toBe('1000-12-31');
  });

  it('gives nothing past the last year a date can name', () => {
    expect(nextDue('9999-12-31', 'daily', 1, '9999-12-31')).toBeNull();
    expect(nextDue('9999-12-01', 'monthly', 1, '9999-12-01')).toBeNull();
  });
});

describe('calendar events', () => {
  it('stores all-day events on dates and timed ones between instants, with their zone', async () => {
    const w = await world();
    const trip = await createEvent(w.owner.scope, { title: 'Trip', allDay: true, start: '2026-12-10', end: '2026-12-12', timeZone: 'Europe/Madrid' });
    expect(trip).toMatchObject({ allDay: true, start: '2026-12-10', end: '2026-12-12', timeZone: null, revision: 1, createdBy: w.owner.id });
    const call = await createEvent(w.editor.scope, {
      title: 'Call with Acme', location: 'Zoom', allDay: false,
      start: '2026-12-10T09:00:00.000Z', end: '2026-12-10T09:30:00.000Z', timeZone: 'Europe/Madrid',
    });
    expect(call).toMatchObject({ allDay: false, timeZone: 'Europe/Madrid', location: 'Zoom', createdBy: w.editor.id });
  });

  it('shows what overlaps the window, with the open tasks due in it', async () => {
    const w = await world();
    await createEvent(w.owner.scope, { title: 'Ends on the first', allDay: true, start: '2026-11-28', end: '2026-12-01' });
    await createEvent(w.owner.scope, { title: 'Before', allDay: true, start: '2026-11-20', end: '2026-11-30' });
    await createEvent(w.owner.scope, { title: 'Starts on the last', allDay: true, start: '2026-12-31', end: '2026-12-31' });
    await createEvent(w.owner.scope, { title: 'After', allDay: true, start: '2027-01-01', end: '2027-01-01' });
    await createEvent(w.owner.scope, { title: 'Late on the 30th, UTC', allDay: false, start: '2026-11-30T23:30:00.000Z', end: '2026-12-01T00:30:00.000Z' });
    await createEvent(w.owner.scope, { title: 'Long gone', allDay: false, start: '2026-11-01T10:00:00.000Z', end: '2026-11-01T11:00:00.000Z' });
    await createTask(w.owner.scope, { title: 'Pay invoice', due: '2026-12-15' });
    await createTask(w.owner.scope, { title: 'Paid', due: '2026-12-16', status: 'completed' });
    await createTask(w.owner.scope, { title: 'No date' });
    await createTask(w.owner.scope, { title: 'Next year', due: '2027-01-01' });

    const read = await calendar(w.member.scope, '2026-12-01', '2027-01-01');
    expect(read.events.map(e => e.title)).toEqual(['Ends on the first', 'Late on the 30th, UTC', 'Starts on the last']);
    expect(read.tasks.map(task => task.title)).toEqual(['Pay invoice']);
    expect(read.canWrite).toBe(false);
  });

  it('moves an event as one span, checked the way a create is', async () => {
    const w = await world();
    const event = await createEvent(w.owner.scope, { title: 'Dinner', allDay: false, start: '2026-12-05T19:00:00.000Z', end: '2026-12-05T21:00:00.000Z', timeZone: 'Europe/Madrid' });
    // Moving the start past the end is a span a create would refuse.
    await expect(w.owner.scope.invoke('drive/update-event', { eventId: event.id, revision: 1, start: '2026-12-05T22:00:00.000Z' }))
      .rejects.toThrow('must end after it starts');
    const moved = await w.owner.scope.invoke<CalendarEvent>('drive/update-event', {
      eventId: event.id, revision: 1, start: '2026-12-06T19:00:00.000Z', end: '2026-12-06T21:00:00.000Z',
    });
    expect(moved).toMatchObject({ start: '2026-12-06T19:00:00.000Z', timeZone: 'Europe/Madrid', revision: 2 });
    // Becoming all-day means dates, and no zone.
    await expect(w.owner.scope.invoke('drive/update-event', { eventId: event.id, revision: 2, allDay: true })).rejects.toThrow('dates');
    const allDay = await w.owner.scope.invoke<CalendarEvent>('drive/update-event', { eventId: event.id, revision: 2, allDay: true, start: '2026-12-06', end: '2026-12-06' });
    expect(allDay).toMatchObject({ allDay: true, timeZone: null, revision: 3 });

    await expect(w.editor.scope.invoke('drive/update-event', { eventId: event.id, revision: 2, title: 'Stale' })).rejects.toThrow('changed since it was read');
    await expect(w.member.scope.invoke('drive/update-event', { eventId: event.id, revision: 3, title: 'Not mine to change' })).rejects.toThrow();

    await w.editor.scope.invoke('drive/delete-event', { eventId: event.id });
    expect((await calendar(w.owner.scope, '2026-12-01', '2026-12-31')).events).toEqual([]);
    await expect(w.editor.scope.invoke('drive/delete-event', { eventId: event.id })).rejects.toThrow('event not found');
  });

  it('refuses a span that is backwards, too long, or written the wrong way for its kind', async () => {
    const w = await world();
    const bad = [
      { allDay: true, start: '2026-12-10', end: '2026-12-09' },
      { allDay: true, start: '2026-12-10T10:00:00.000Z', end: '2026-12-10T11:00:00.000Z' },
      { allDay: false, start: '2026-12-10', end: '2026-12-11' },
      { allDay: false, start: '2026-12-10T10:00:00.000Z', end: '2026-12-10T10:00:00.000Z' },
      { allDay: false, start: '2026-12-10T10:00:00+01:00', end: '2026-12-10T11:00:00+01:00' },
      { allDay: true, start: '2026-01-01', end: '2027-01-02' },
    ];
    for (const times of bad) await expect(createEvent(w.owner.scope, { title: 'Bad', ...times })).rejects.toThrow();
    await expect(createEvent(w.member.scope, { title: 'Not a writer', allDay: true, start: '2026-12-10', end: '2026-12-10' })).rejects.toThrow();
    await expect(createEvent(w.narrow.scope, { title: 'Folder share', allDay: true, start: '2026-12-10', end: '2026-12-10' })).rejects.toThrow();
  });

  it('refuses a window that is backwards or wider than a few months', async () => {
    const w = await world();
    await expect(calendar(w.owner.scope, '2026-12-10', '2026-12-10')).rejects.toThrow();
    await expect(calendar(w.owner.scope, '2026-01-01', '2026-06-01')).rejects.toThrow();
    await expect(calendar(w.narrow.scope, '2026-12-01', '2026-12-31')).rejects.toThrow();
  });
});

describe('eventTimesProblem', () => {
  it('accepts a one-day all-day event and a year at most', () => {
    expect(eventTimesProblem(true, '2026-12-10', '2026-12-10')).toBeNull();
    expect(eventTimesProblem(true, '2026-01-01', '2026-12-31')).toBeNull();
    expect(eventTimesProblem(true, '2028-02-29', '2028-02-29')).toBeNull();
    expect(eventTimesProblem(true, '2027-02-29', '2027-02-29')).not.toBeNull();
  });
});

describe('tasks shown later', () => {
  const update = (scope: Scope, task: Pick<Task, 'id' | 'revision'>, change: Record<string, unknown>) =>
    scope.invoke<UpdatedTask>('drive/update-task', { taskId: task.id, revision: task.revision, ...change });
  const read = (scope: Scope) => scope.invoke<{ tasks: Task[]; settings: TaskSettings }>('drive/list-tasks', {});

  it('keeps a task’s show-from date, and still reads it with the open ones', async () => {
    const w = await world();
    const bill = await createTask(w.owner.scope, { title: 'Pay electricity', due: '2027-01-31', showFrom: '2027-01-25' });
    expect(bill.showFrom).toBe('2027-01-25');
    expect(await createTask(w.owner.scope, { title: 'Plain' })).toMatchObject({ showFrom: null });
    // Every open task is read: Later is the list's to draw, so search still finds it.
    expect((await read(w.member.scope)).tasks.map(t => [t.title, t.showFrom])).toEqual([['Pay electricity', '2027-01-25'], ['Plain', null]]);

    const moved = await update(w.editor.scope, bill, { showFrom: '2027-01-20' });
    expect(moved.showFrom).toBe('2027-01-20');
    // Left out, it stays; null hands it back to the space's setting.
    expect((await update(w.editor.scope, moved, { title: 'Pay the electricity bill' })).showFrom).toBe('2027-01-20');
    expect((await update(w.editor.scope, { id: bill.id, revision: 3 }, { showFrom: null })).showFrom).toBeNull();
  });

  it('refuses a show-from date after the due date, however the two arrive', async () => {
    const w = await world();
    await expect(createTask(w.owner.scope, { title: 'Backwards', due: '2027-01-10', showFrom: '2027-01-11' })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(createTask(w.owner.scope, { title: 'Not a date', showFrom: '25/1' })).rejects.toThrow();
    const task = await createTask(w.owner.scope, { title: 'Ok', due: '2027-01-10', showFrom: '2027-01-10' });
    // Moving the due date before it is the same mistake.
    await expect(update(w.owner.scope, task, { due: '2027-01-05' })).rejects.toMatchObject({ code: 'validation_failed' });
    // An undated task can still wait.
    expect(await createTask(w.owner.scope, { title: 'Someday', showFrom: '2027-03-01' })).toMatchObject({ due: null, showFrom: '2027-03-01' });
  });

  it('gives the next task of a repeat the same lead, or leaves it to the space', async () => {
    const w = await world();
    const rent = await createTask(w.owner.scope, { title: 'Rent', due: '2027-01-31', showFrom: '2027-01-24', recurrence: { frequency: 'monthly' } });
    const next = (await update(w.owner.scope, rent, { status: 'completed' })).next!;
    // A day named once becomes a lead time: a week before, again, on the last day of a short month too.
    expect(next).toMatchObject({ due: '2027-02-28', showFrom: null, showBefore: 'P1W' });
    expect(taskSection(next, '2027-02-20')).toBe('later');
    expect(taskSection(next, '2027-02-21')).toBe('upcoming');

    const bins = await createTask(w.owner.scope, { title: 'Bins', due: '2027-01-05', recurrence: { frequency: 'weekly' } });
    expect((await update(w.owner.scope, bins, { status: 'completed' })).next).toMatchObject({ due: '2027-01-12', showFrom: null });
  });

  it('keeps a lead time per task, which every task of its repeat keeps', async () => {
    const w = await world();
    const invoice = await createTask(w.owner.scope, { title: 'Pay invoice', due: '2027-02-10', showBefore: 'P3D', recurrence: { frequency: 'monthly' } });
    expect(invoice).toMatchObject({ showBefore: 'P3D', showFrom: null });
    const inspection = await createTask(w.owner.scope, { title: 'Book the car inspection', due: '2027-03-01', showBefore: 'P2W' });
    const radio = await createTask(w.owner.scope, { title: 'Renew the radio licence', due: '2027-09-01', showBefore: 'always' });
    expect((await read(w.member.scope)).tasks.map(t => [t.title, t.showBefore])).toEqual([
      ['Pay invoice', 'P3D'], ['Book the car inspection', 'P2W'], ['Renew the radio licence', 'always'],
    ]);
    // Three days before, not the space's seven.
    expect(taskSection(invoice, '2027-02-06')).toBe('later');
    expect(taskSection(invoice, '2027-02-07')).toBe('upcoming');
    expect(taskSection(inspection, '2027-02-14')).toBe('later');
    expect(taskSection(inspection, '2027-02-15')).toBe('upcoming');
    expect(taskSection(radio, '2026-12-10')).toBe('upcoming');

    // Next month's invoice shows three days before its own due date.
    const next = (await update(w.editor.scope, invoice, { status: 'completed' })).next!;
    expect(next).toMatchObject({ due: '2027-03-10', showBefore: 'P3D', showFrom: null });
    expect(taskSection(next, '2027-03-06')).toBe('later');
    expect(taskSection(next, '2027-03-07')).toBe('upcoming');

    // Left out, it stays; null hands it back to the space.
    expect((await update(w.owner.scope, inspection, { title: 'Book the MOT' })).showBefore).toBe('P2W');
    expect((await update(w.owner.scope, { id: inspection.id, revision: 2 }, { showBefore: null })).showBefore).toBeNull();
    for (const showBefore of ['3 days', 'P1M', 'P53W', 'P400D', 'never', '']) {
      await expect(createTask(w.owner.scope, { title: 'Bad lead', due: '2027-03-01', showBefore })).rejects.toThrow();
    }
  });

  it('keeps the space’s setting, which only an editor changes', async () => {
    const w = await world();
    expect((await read(w.member.scope)).settings).toEqual({ showDaysBefore: 7 });
    await expect(w.member.scope.invoke('drive/update-task-settings', { showDaysBefore: 3 })).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(w.editor.scope.invoke('drive/update-task-settings', { showDaysBefore: 366 })).rejects.toThrow();
    expect(await w.editor.scope.invoke('drive/update-task-settings', { showDaysBefore: 14 })).toEqual({ showDaysBefore: 14 });
    expect(await w.owner.scope.invoke('drive/update-task-settings', { showDaysBefore: 0 })).toEqual({ showDaysBefore: 0 });
    expect((await read(w.member.scope)).settings).toEqual({ showDaysBefore: 0 });
  });
});

describe('taskSection', () => {
  const today = '2026-12-10';
  const at = (due: string | null, showFrom: string | null = null, settings?: TaskSettings) => taskSection({ due, showFrom }, today, settings);

  it('sorts by due date, and holds back what is not due to be seen', () => {
    expect(at('2026-12-09')).toBe('overdue');
    expect(at('2026-01-01')).toBe('overdue');
    expect(at('2026-12-10')).toBe('today');
    expect(at('2026-12-11')).toBe('upcoming');
    // Seven days ahead is the edge of Upcoming; the eighth waits.
    expect(at('2026-12-17')).toBe('upcoming');
    expect(at('2026-12-18')).toBe('later');
    expect(at(null)).toBe('no-date');
  });

  it('follows the space’s setting', () => {
    expect(at('2026-12-18', null, { showDaysBefore: 14 })).toBe('upcoming');
    expect(at('2026-12-11', null, { showDaysBefore: 0 })).toBe('later');
    expect(at('2026-12-10', null, { showDaysBefore: 0 })).toBe('today');
  });

  it('lets a task’s own show-from date outrank the setting either way', () => {
    // Due in three days, but asked to wait until the day before.
    expect(at('2026-12-13', '2026-12-12')).toBe('later');
    expect(at('2026-12-13', '2026-12-10')).toBe('upcoming');
    // Due in two months, asked to show now: Upcoming, however far off.
    expect(at('2027-02-10', '2026-12-01')).toBe('upcoming');
    expect(at(null, '2026-12-11')).toBe('later');
    expect(at(null, '2026-12-10')).toBe('no-date');
  });

  it('never holds back what is due today or overdue', () => {
    expect(at('2026-12-10', '2026-12-20')).toBe('today');
    expect(at('2026-12-01', '2026-12-20')).toBe('overdue');
  });

  it('works on calendar dates, across a change of clocks and a year', () => {
    // Europe/Madrid goes to summer time on 28 March 2027 and back on 31 October.
    expect(taskSection({ due: '2027-04-03' }, '2027-03-27')).toBe('upcoming');
    expect(taskSection({ due: '2027-04-04' }, '2027-03-27')).toBe('later');
    expect(taskSection({ due: '2027-11-06' }, '2027-10-30')).toBe('upcoming');
    expect(taskSection({ due: '2027-01-06' }, '2026-12-30')).toBe('upcoming');
    expect(taskSection({ due: '2027-01-07' }, '2026-12-30')).toBe('later');
  });
});

describe('lead times', () => {
  it('reads days and weeks, and writes whole weeks as weeks', () => {
    expect([leadDays('P3D'), leadDays('P2W'), leadDays('P0D'), leadDays('P52W'), leadDays('P365D')]).toEqual([3, 14, 0, 364, 365]);
    expect([leadDays('always'), leadDays('P53W'), leadDays('P1M'), leadDays('p3d')]).toEqual([null, null, null, null]);
    expect([leadOf(0), leadOf(3), leadOf(7), leadOf(14), leadOf(10)]).toEqual(['P0D', 'P3D', 'P1W', 'P2W', 'P10D']);
  });

  it('hands the next task of a repeat its lead time, or the lead of the day it named', () => {
    expect(nextShowBefore({ due: '2027-01-31', showFrom: null, showBefore: 'P3D' })).toBe('P3D');
    expect(nextShowBefore({ due: '2027-01-31', showFrom: '2027-01-24', showBefore: null })).toBe('P1W');
    expect(nextShowBefore({ due: '2027-03-31', showFrom: '2027-03-25', showBefore: 'P2W' })).toBe('P6D');
    expect(nextShowBefore({ due: '2027-01-31', showFrom: null, showBefore: null })).toBeNull();
  });

  it('lets a task’s own lead time outrank the space, and its own day outrank both', () => {
    const today = '2026-12-10';
    expect(taskSection({ due: '2026-12-14', showBefore: 'P3D' }, today)).toBe('later');
    expect(taskSection({ due: '2026-12-13', showBefore: 'P3D' }, today)).toBe('upcoming');
    expect(taskSection({ due: '2026-12-24', showBefore: 'P2W' }, today)).toBe('upcoming');
    expect(taskSection({ due: '2026-12-25', showBefore: 'P2W' }, today)).toBe('later');
    expect(taskSection({ due: '2026-12-11', showBefore: 'P0D' }, today)).toBe('later');
    expect(taskSection({ due: '2027-12-31', showBefore: 'always' }, today)).toBe('upcoming');
    expect(taskSection({ due: '2026-12-24', showBefore: 'P2W', showFrom: '2026-12-20' }, today)).toBe('later');
    // Nothing holds back what is due today.
    expect(taskSection({ due: today, showBefore: 'P0D', showFrom: '2026-12-20' }, today)).toBe('today');
  });
});
