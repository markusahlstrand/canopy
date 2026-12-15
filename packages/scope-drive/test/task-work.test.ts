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
  allStepsDone, foldActivity, listedOnItsOwn, stepProgress, stepsByParent,
  type Task, type TaskActivity, type TaskLink, type UpdatedTask,
} from '../spec/model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'task-work-')); dirs.push(dir);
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
  const folder = await owner.scope.invoke<{ id: string }>('drive/create-folder', { parentId: ROOT_FOLDER_ID, name: 'Shared' });
  // Reads one folder and nothing else: not the space, so not its tasks.
  const narrowId = principalId.parse(ulid());
  await host.admin.grant(staff, { principalId: narrowId, permission: DRIVE_PERM.read, node: { tenantId: t, scopeId: s },
    entity: { entityType: 'folder', entityId: folder.id }, grantedBy: owner.id });
  const narrow = { id: narrowId, scope: await host.getScope(narrowId, t, s) };
  const file = async (name: string, folderId = ROOT_FOLDER_ID) =>
    owner.scope.invoke<{ id: string; name: string }>('drive/ensure-file', { folderId, name });
  return { owner, editor, member, narrow, folder, file };
}

type Scope = Awaited<ReturnType<typeof world>>['owner']['scope'];
type Detail = { task: Task; steps: Task[]; links: TaskLink[]; activity: TaskActivity[]; activityCursor: string | null; hasMoreActivity: boolean; canWrite: boolean };
const create = (scope: Scope, input: Record<string, unknown>) => scope.invoke<Task>('drive/create-task', input);
const update = (scope: Scope, task: Pick<Task, 'id' | 'revision'>, change: Record<string, unknown>) =>
  scope.invoke<UpdatedTask>('drive/update-task', { taskId: task.id, revision: task.revision, ...change });
const detail = (scope: Scope, taskId: string) => scope.invoke<Detail>('drive/get-task', { taskId });
const list = (scope: Scope, show?: 'all') =>
  scope.invoke<{ tasks: Task[]; steps: Task[] }>('drive/list-tasks', show ? { show } : {});
const feed = (scope: Scope, after?: string, limit?: number) =>
  scope.invoke<{ entries: TaskActivity[]; cursor: string | null; hasMore: boolean }>('drive/task-activity', {
    ...(after ? { after } : {}), ...(limit ? { limit } : {}),
  });

describe('steps', () => {
  it('keeps a checklist in order, reorders it, and refuses an order read before a step was added', async () => {
    const w = await world();
    const deck = await create(w.owner.scope, { title: 'Build the deck' });
    const a = await create(w.owner.scope, { title: 'Measure', parentId: deck.id });
    const b = await create(w.owner.scope, { title: 'Buy boards', parentId: deck.id });
    const c = await create(w.editor.scope, { title: 'Screw down', parentId: deck.id });
    expect([a, b, c].map(step => [step.parentId, step.position])).toEqual([[deck.id, 1], [deck.id, 2], [deck.id, 3]]);
    expect((await detail(w.member.scope, deck.id)).steps.map(step => step.title)).toEqual(['Measure', 'Buy boards', 'Screw down']);

    const reordered = await w.owner.scope.invoke<{ steps: Task[] }>('drive/reorder-steps', { taskId: deck.id, order: [b.id, a.id, c.id] });
    expect(reordered.steps.map(step => step.title)).toEqual(['Buy boards', 'Measure', 'Screw down']);
    // Read before "Seal" was added: the order would lose it.
    await create(w.owner.scope, { title: 'Seal', parentId: deck.id });
    await expect(w.owner.scope.invoke('drive/reorder-steps', { taskId: deck.id, order: [c.id, b.id, a.id] })).rejects.toMatchObject({ code: 'conflict' });
    await expect(w.member.scope.invoke('drive/reorder-steps', { taskId: deck.id, order: [a.id] })).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('goes one level deep, never repeats, and stays on its task\'s list', async () => {
    const w = await world();
    const errands = await w.owner.scope.invoke<{ id: string }>('drive/create-task-list', { name: 'Errands' });
    const task = await create(w.owner.scope, { title: 'Car service', listId: errands.id });
    const step = await create(w.owner.scope, { title: 'Book a time', parentId: task.id, listId: null });
    expect(step.listId).toBe(errands.id);
    await expect(create(w.owner.scope, { title: 'Deeper', parentId: step.id })).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(create(w.owner.scope, { title: 'Weekly', parentId: task.id, due: '2026-12-20', recurrence: { frequency: 'weekly' } }))
      .rejects.toMatchObject({ code: 'validation_failed' });
    await expect(update(w.owner.scope, step, { listId: null })).rejects.toMatchObject({ code: 'validation_failed' });

    // Moving the task moves its steps.
    await update(w.owner.scope, task, { listId: null });
    expect((await detail(w.owner.scope, step.id)).task.listId).toBeNull();
  });

  it('lists a step on its own only with a date or a person of its own, and every step with its task for the checklist', async () => {
    const w = await world();
    const task = await create(w.owner.scope, { title: 'Renovate bathroom' });
    const quiet = await create(w.owner.scope, { title: 'Pick tiles', parentId: task.id });
    const dated = await create(w.owner.scope, { title: 'Call the plumber', parentId: task.id, due: '2026-12-18' });
    const mine = await create(w.owner.scope, { title: 'Order grout', parentId: task.id, assignee: w.owner.id });
    await update(w.owner.scope, quiet, { status: 'completed' });

    const read = await list(w.owner.scope);
    expect(read.tasks.map(t => t.title).sort()).toEqual(['Call the plumber', 'Order grout', 'Renovate bathroom']);
    expect(read.steps.map(t => t.title)).toEqual(['Pick tiles', 'Call the plumber', 'Order grout']);
    const steps = stepsByParent(read.steps).get(task.id)!;
    expect(stepProgress(steps)).toEqual({ done: 1, total: 3 });
    expect(allStepsDone(steps)).toBe(false);
    expect([quiet, dated, mine].map(listedOnItsOwn)).toEqual([false, true, true]);

    // Its task finished: a step is no longer anyone's next thing to do on its own.
    const parent = (await detail(w.owner.scope, task.id)).task;
    await update(w.owner.scope, parent, { status: 'completed' });
    expect((await list(w.owner.scope)).tasks.map(t => t.title)).toEqual([]);
    const calendar = await w.owner.scope.invoke<{ tasks: Task[] }>('drive/calendar', { from: '2026-12-01', to: '2027-01-01' });
    expect(calendar.tasks).toEqual([]);
    expect(dated.id && mine.id).toBeTruthy();
  });

  it('starts a repeating task\'s checklist over on the next one, and keeps the ticked steps with the one ticked off', async () => {
    const w = await world();
    const bills = await create(w.owner.scope, { title: 'Pay the bills', due: '2026-12-25', recurrence: { frequency: 'monthly' } });
    const gather = await create(w.owner.scope, { title: 'Gather invoices', parentId: bills.id, due: '2026-12-20', assignee: w.owner.id });
    const pay = await create(w.owner.scope, { title: 'Pay in the bank app', parentId: bills.id });
    await update(w.owner.scope, gather, { status: 'completed' });
    await update(w.owner.scope, pay, { status: 'completed' });
    expect(allStepsDone((await detail(w.owner.scope, bills.id)).steps)).toBe(true);
    // Offered, never done for them.
    expect((await detail(w.owner.scope, bills.id)).task.status).toBe('needs-action');

    const ticked = await update(w.owner.scope, (await detail(w.owner.scope, bills.id)).task, { status: 'completed' });
    expect(ticked.next).toMatchObject({ due: '2027-01-25', parentId: null });
    const next = await detail(w.owner.scope, ticked.next!.id);
    expect(next.steps.map(s => [s.title, s.status, s.due, s.assignee, s.position])).toEqual([
      ['Gather invoices', 'needs-action', '2027-01-20', w.owner.id, 1],
      ['Pay in the bank app', 'needs-action', null, null, 2],
    ]);
    expect((await detail(w.owner.scope, bills.id)).steps.map(s => s.status)).toEqual(['completed', 'completed']);

    // Opened again before anyone touched the next one: it goes, with its steps.
    await update(w.owner.scope, ticked, { status: 'needs-action' });
    await expect(detail(w.owner.scope, next.task.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(detail(w.owner.scope, next.steps[0]!.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('keeps the next one of a repeat once a step of it was ticked, rather than throwing that work away', async () => {
    const w = await world();
    const bills = await create(w.owner.scope, { title: 'Water the plants', due: '2026-12-14', recurrence: { frequency: 'weekly' } });
    await create(w.owner.scope, { title: 'Living room', parentId: bills.id });
    const ticked = await update(w.owner.scope, bills, { status: 'completed' });
    const nextStep = (await detail(w.owner.scope, ticked.next!.id)).steps[0]!;
    await update(w.owner.scope, nextStep, { status: 'completed' });
    const reopened = await update(w.owner.scope, ticked, { status: 'needs-action' });
    expect(reopened.withdrawnTaskId).toBeNull();
    expect((await detail(w.owner.scope, ticked.next!.id)).steps).toHaveLength(1);
  });

  it('keeps the next one of a repeat once anything was done to it: a step added, a note, a link, a new order', async () => {
    const w = await world();
    const doc = await w.file('receipts.pdf');
    const work: [string, (next: Detail) => Promise<unknown>][] = [
      ['a step added', next => create(w.owner.scope, { title: 'Also the balcony', parentId: next.task.id })],
      ['a note', next => w.owner.scope.invoke('drive/add-task-note', { taskId: next.task.id, body: 'Started' })],
      ['a note on a step', next => w.owner.scope.invoke('drive/add-task-note', { taskId: next.steps[0]!.id, body: 'Started' })],
      ['a link', next => w.owner.scope.invoke('drive/link-task', { taskId: next.task.id, ref: doc.id })],
      ['a new order', next => w.owner.scope.invoke('drive/reorder-steps', { taskId: next.task.id, order: [next.steps[1]!.id, next.steps[0]!.id] })],
    ];
    for (const [what, act] of work) {
      const task = await create(w.owner.scope, { title: `Water the plants (${what})`, due: '2026-12-14', recurrence: { frequency: 'weekly' } });
      await create(w.owner.scope, { title: 'Living room', parentId: task.id });
      await create(w.owner.scope, { title: 'Kitchen', parentId: task.id });
      const ticked = await update(w.owner.scope, task, { status: 'completed' });
      await act(await detail(w.owner.scope, ticked.next!.id));
      const reopened = await update(w.owner.scope, ticked, { status: 'needs-action' });
      expect([what, reopened.withdrawnTaskId]).toEqual([what, null]);
      expect((await detail(w.owner.scope, ticked.next!.id)).task.id).toBe(ticked.next!.id);
    }
    // The order it already has is no new order, and says nothing in the log.
    const task = await create(w.owner.scope, { title: 'Bins out', due: '2026-12-14', recurrence: { frequency: 'weekly' } });
    const a = await create(w.owner.scope, { title: 'Paper', parentId: task.id });
    const b = await create(w.owner.scope, { title: 'Glass', parentId: task.id });
    await w.owner.scope.invoke('drive/reorder-steps', { taskId: task.id, order: [a.id, b.id] });
    expect((await detail(w.owner.scope, task.id)).activity.map(e => e.kind)).toEqual(['step-added', 'step-added']);
    await w.owner.scope.invoke('drive/reorder-steps', { taskId: task.id, order: [b.id, a.id] });
    expect((await detail(w.owner.scope, task.id)).activity.at(-1)).toMatchObject({ kind: 'steps-reordered', to: `${b.id},${a.id}` });
  }, 30_000);

  it('moves a step\'s day to show from with its repeat, with or without a date of its own', async () => {
    const w = await world();
    const task = await create(w.owner.scope, { title: 'Pay the rent', due: '2026-12-25', recurrence: { frequency: 'monthly' } });
    await create(w.owner.scope, { title: 'Check the balance', parentId: task.id, showFrom: '2026-12-20' });
    await create(w.owner.scope, { title: 'Ask for the invoice', parentId: task.id, due: '2026-12-22', showFrom: '2026-12-18' });
    const { next } = await update(w.owner.scope, task, { status: 'completed' });
    expect((await detail(w.owner.scope, next!.id)).steps.map(s => [s.title, s.due, s.showFrom])).toEqual([
      ['Check the balance', null, '2027-01-20'],
      ['Ask for the invoice', '2027-01-22', '2027-01-18'],
    ]);
  });

  it('keeps a task with steps off shopping lists, and a list whose tasks have steps a list of things to do', async () => {
    const w = await world();
    const todo = await w.owner.scope.invoke<{ id: string; revision: number }>('drive/create-task-list', { name: 'House' });
    const groceries = await w.owner.scope.invoke<{ id: string }>('drive/create-task-list', { name: 'Groceries', kind: 'shopping' });
    const task = await create(w.owner.scope, { title: 'Paint the hall', listId: todo.id });
    const step = await create(w.owner.scope, { title: 'Buy paint', parentId: task.id });
    await expect(update(w.owner.scope, task, { listId: groceries.id })).rejects.toThrow(/no steps/);
    await expect(w.owner.scope.invoke('drive/update-task-list', { listId: todo.id, revision: todo.revision, kind: 'shopping' }))
      .rejects.toMatchObject({ code: 'conflict' });
    // Without its steps it may go.
    await w.owner.scope.invoke('drive/delete-task', { taskId: step.id });
    await expect(w.owner.scope.invoke('drive/update-task-list', { listId: todo.id, revision: todo.revision, kind: 'shopping' })).resolves.toMatchObject({ kind: 'shopping' });
  });

    it('removes a task\'s steps with it, and logs a step removed on its own', async () => {
    const w = await world();
    const task = await create(w.owner.scope, { title: 'Move house' });
    const box = await create(w.owner.scope, { title: 'Buy boxes', parentId: task.id, due: '2026-12-20' });
    const tape = await create(w.owner.scope, { title: 'Buy tape', parentId: task.id });
    await w.owner.scope.invoke('drive/delete-task', { taskId: tape.id });
    expect((await detail(w.owner.scope, task.id)).activity.map(e => [e.kind, e.title])).toEqual([
      ['step-added', 'Buy boxes'], ['step-added', 'Buy tape'], ['step-removed', 'Buy tape'],
    ]);
    await w.owner.scope.invoke('drive/delete-task', { taskId: task.id });
    await expect(detail(w.owner.scope, box.id)).rejects.toMatchObject({ code: 'not_found' });
    expect(await list(w.owner.scope)).toMatchObject({ tasks: [], steps: [] });
  });

  it('is in its task\'s project: added there, moved with it, carried over a repeat, and counted in its task', async () => {
    const w = await world();
    const project = (input: Record<string, unknown>) => w.owner.scope.invoke<{ id: string; openTasks: number }>('drive/create-project', input);
    const deck = await project({ name: 'Bygga altan' }), shed = await project({ name: 'Måla förrådet' });
    const build = await create(w.owner.scope, { title: 'Lay the boards', projectId: deck.id, due: '2026-12-15', recurrence: { frequency: 'weekly', interval: 1 } });
    const saw = await create(w.owner.scope, { title: 'Saw the boards', parentId: build.id, projectId: shed.id, milestone: true });
    // Its task's project, whatever the step says; never a milestone.
    expect(saw).toMatchObject({ projectId: deck.id, milestone: false });
    await expect(update(w.owner.scope, saw, { projectId: shed.id })).rejects.toThrow(/project/);
    // A project's tasks are its tasks: a step counts in the one it belongs to.
    expect(await w.owner.scope.invoke('drive/get-project', { projectId: deck.id })).toMatchObject({ openTasks: 1 });
    const byProject = await w.owner.scope.invoke<{ tasks: Task[]; steps: Task[] }>('drive/list-tasks', { projectId: deck.id });
    expect(byProject.tasks.map(t => t.title)).toEqual(['Lay the boards']);
    expect(byProject.steps.map(t => t.title)).toEqual(['Saw the boards']);

    // Ticked off: the next one's steps are in its project.
    const { next } = await update(w.owner.scope, build, { status: 'completed' });
    expect((await detail(w.owner.scope, next!.id)).steps).toMatchObject([{ title: 'Saw the boards', projectId: deck.id }]);
    // Moved to another project: its steps go with it.
    const moved = await update(w.owner.scope, next!, { projectId: shed.id });
    expect((await detail(w.owner.scope, moved.id)).steps).toMatchObject([{ projectId: shed.id }]);
    expect(await w.owner.scope.invoke('drive/get-project', { projectId: shed.id })).toMatchObject({ openTasks: 1 });

    // A thing to buy has no steps.
    const groceries = await w.owner.scope.invoke<{ id: string }>('drive/create-task-list', { name: 'Groceries', kind: 'shopping' });
    const milk = await create(w.owner.scope, { title: 'Milk', listId: groceries.id });
    await expect(create(w.owner.scope, { title: 'Check the date', parentId: milk.id })).rejects.toThrow(/no steps/);
  });
});

describe('the log', () => {
  it('records each change with who made it, and a step ticked off on its task too', async () => {
    const w = await world();
    const task = await create(w.owner.scope, { title: 'Fix the car' });
    const step = await create(w.owner.scope, { title: 'Call the garage', parentId: task.id });
    const changed = await update(w.editor.scope, task, {
      title: 'Fix the car (brakes)', due: '2026-12-19', assignee: w.editor.id, status: 'in-process', showBefore: 'P3D',
    });
    await update(w.editor.scope, step, { status: 'completed' });
    await update(w.owner.scope, changed, { showBefore: null, showFrom: '2026-12-16' });

    const log = (await detail(w.member.scope, task.id)).activity;
    expect(log.map(e => [e.kind, e.field, e.from, e.to, e.actor === w.editor.id ? 'editor' : 'owner'])).toEqual([
      ['step-added', null, null, null, 'owner'],
      ['changed', 'title', 'Fix the car', 'Fix the car (brakes)', 'editor'],
      ['changed', 'status', 'needs-action', 'in-process', 'editor'],
      ['changed', 'due', null, '2026-12-19', 'editor'],
      ['changed', 'assignee', null, w.editor.id, 'editor'],
      ['changed', 'show', null, 'P3D', 'editor'],
      ['step-done', null, null, null, 'editor'],
      ['changed', 'show', 'P3D', '2026-12-16', 'owner'],
    ]);
    // The step's own log has its own change.
    expect((await detail(w.owner.scope, step.id)).activity.map(e => [e.kind, e.field, e.to])).toEqual([['changed', 'status', 'completed']]);
  });

  it('takes notes, with a document attached, and lets only whoever wrote one take it back', async () => {
    const w = await world();
    const task = await create(w.owner.scope, { title: 'Fix the car' });
    const receipt = await w.file('receipt.pdf');
    const note = await w.editor.scope.invoke<TaskActivity>('drive/add-task-note', {
      taskId: task.id, body: 'Ringde verkstaden, återkommer fredag', fileId: receipt.id,
    });
    expect(note).toMatchObject({ kind: 'note', actor: w.editor.id, body: 'Ringde verkstaden, återkommer fredag', ref: receipt.id, title: 'receipt.pdf', readable: true });
    await expect(w.member.scope.invoke('drive/add-task-note', { taskId: task.id, body: 'Me too' })).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(w.owner.scope.invoke('drive/delete-task-note', { taskId: task.id, noteId: note.id })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(w.owner.scope.invoke('drive/add-task-note', { taskId: task.id, body: '  ' })).rejects.toThrow(/too_small/);

    await w.editor.scope.invoke('drive/delete-task-note', { taskId: task.id, noteId: note.id });
    const log = (await detail(w.owner.scope, task.id)).activity;
    expect(log.map(e => e.kind)).toEqual(['note-removed']);
    await expect(w.editor.scope.invoke('drive/delete-task-note', { taskId: task.id, noteId: note.id })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('is read by a device in pages after a cursor, and folds into each task\'s log and links', async () => {
    const w = await world();
    const a = await create(w.owner.scope, { title: 'A' });
    const b = await create(w.owner.scope, { title: 'B' });
    const doc = await w.file('plan.pdf');
    const first = await w.owner.scope.invoke<TaskActivity>('drive/add-task-note', { taskId: a.id, body: 'one' });
    await w.owner.scope.invoke('drive/add-task-note', { taskId: b.id, body: 'two' });
    const link = await w.owner.scope.invoke<TaskLink>('drive/link-task', { taskId: a.id, ref: doc.id });

    const page1 = await feed(w.member.scope, undefined, 2);
    expect(page1).toMatchObject({ hasMore: true });
    expect(page1.entries.map(e => e.body)).toEqual(['one', 'two']);
    const page2 = await feed(w.member.scope, page1.cursor!, 2);
    expect(page2).toMatchObject({ hasMore: false });
    expect(page2.entries.map(e => e.kind)).toEqual(['link-added']);

    // What came after: a note taken back and a link taken off.
    await w.owner.scope.invoke('drive/delete-task-note', { taskId: a.id, noteId: first.id });
    await w.owner.scope.invoke('drive/unlink-task', { taskId: a.id, linkId: link.id });
    const page3 = await feed(w.member.scope, page2.cursor!);
    expect(page3.entries.map(e => e.kind)).toEqual(['note-removed', 'link-removed']);
    expect((await feed(w.member.scope, page3.cursor!)).entries).toEqual([]);

    const folded = foldActivity([...page3.entries, ...page1.entries, ...page2.entries, ...page1.entries]);
    expect(folded.get(a.id)!.log.map(e => e.kind)).toEqual(['link-added', 'note-removed', 'link-removed']);
    expect(folded.get(a.id)!.links).toEqual([]);
    expect(folded.get(b.id)!.log.map(e => e.body)).toEqual(['two']);
    await expect(feed(w.narrow.scope)).rejects.toMatchObject({ code: 'permission_denied' });
  });
});

describe('the log, of what changed along with something else', () => {
  it('says a step went to another list when its task did, and a task was left by whoever leaves the space', async () => {
    const w = await world();
    const errands = await w.owner.scope.invoke<{ id: string }>('drive/create-task-list', { name: 'Errands' });
    const task = await create(w.owner.scope, { title: 'Car service' });
    const step = await create(w.owner.scope, { title: 'Book a time', parentId: task.id });
    await update(w.owner.scope, task, { listId: errands.id });
    expect((await detail(w.owner.scope, step.id)).activity).toMatchObject([{ kind: 'changed', field: 'list', from: null, to: errands.id, actor: w.owner.id }]);

    await w.editor.scope.invoke('drive/record-person', { name: 'Edda' });
    const theirs = await create(w.owner.scope, { title: 'Theirs', assignee: w.editor.id });
    await w.owner.scope.invoke('drive/forget-person', { principal: w.editor.id });
    expect((await detail(w.owner.scope, theirs.id)).activity).toMatchObject([{ kind: 'changed', field: 'assignee', from: w.editor.id, to: null }]);
  });

  it('reads a long log of one task in pages', async () => {
    const w = await world();
    const task = await create(w.owner.scope, { title: 'Renovate the bathroom' });
    for (let i = 0; i < 3; i++) await w.owner.scope.invoke('drive/add-task-note', { taskId: task.id, body: `note ${i}` });
    const first = await detail(w.member.scope, task.id);
    expect(first).toMatchObject({ hasMoreActivity: false, activityCursor: first.activity.at(-1)!.id });
    const after = await w.member.scope.invoke<Detail>('drive/get-task', { taskId: task.id, activityAfter: first.activity[0]!.id });
    expect(after.activity.map(e => e.body)).toEqual(['note 1', 'note 2']);
    expect(after).toMatchObject({ hasMoreActivity: false, activityCursor: first.activity.at(-1)!.id });
    const past = await w.member.scope.invoke<Detail>('drive/get-task', { taskId: task.id, activityAfter: first.activityCursor! });
    expect(past).toMatchObject({ activity: [], hasMoreActivity: false, activityCursor: first.activityCursor });
  });
});

describe('links', () => {
  it('links a document to a task, shows it from both sides, logs it, and links it once', async () => {
    const w = await world();
    const task = await create(w.owner.scope, { title: 'Insurance claim' });
    const other = await create(w.owner.scope, { title: 'Tax return' });
    const doc = await w.file('policy.pdf', w.folder.id);
    const link = await w.editor.scope.invoke<TaskLink>('drive/link-task', { taskId: task.id, kind: 'file', ref: doc.id });
    expect(link).toMatchObject({ kind: 'file', ref: doc.id, title: 'policy.pdf', readable: true, linkedBy: w.editor.id });
    expect(await w.editor.scope.invoke<TaskLink>('drive/link-task', { taskId: task.id, ref: doc.id })).toMatchObject({ id: link.id });
    await w.owner.scope.invoke('drive/link-task', { taskId: other.id, ref: doc.id });

    expect((await detail(w.member.scope, task.id)).links.map(l => l.id)).toEqual([link.id]);
    const fromFile = await w.member.scope.invoke<{ tasks: (Task & { linkId: string })[]; canWrite: boolean }>('drive/file-tasks', { fileId: doc.id });
    expect(fromFile.tasks.map(t => [t.title, t.linkId === link.id])).toEqual([['Insurance claim', true], ['Tax return', false]]);
    expect(fromFile.canWrite).toBe(false);

    // The document's own name, as it is now.
    await w.owner.scope.invoke('drive/rename-file', { fileId: doc.id, name: 'home-policy.pdf' });
    expect((await detail(w.owner.scope, task.id)).links[0]!.title).toBe('home-policy.pdf');

    await w.owner.scope.invoke('drive/unlink-task', { taskId: task.id, linkId: link.id });
    expect((await detail(w.owner.scope, task.id)).links).toEqual([]);
    expect((await w.owner.scope.invoke<{ tasks: Task[] }>('drive/file-tasks', { fileId: doc.id })).tasks.map(t => t.title)).toEqual(['Tax return']);
    expect((await detail(w.owner.scope, task.id)).activity.map(e => [e.kind, e.title])).toEqual([
      ['link-added', 'policy.pdf'], ['link-removed', 'policy.pdf'],
    ]);
  });

  it('links only a document there is, only what can be linked yet, and shows none of a space\'s tasks to a reader of one folder', async () => {
    const w = await world();
    const task = await create(w.owner.scope, { title: 'Insurance claim' });
    const doc = await w.file('policy.pdf', w.folder.id);
    await expect(w.owner.scope.invoke('drive/link-task', { taskId: task.id, ref: 'no-such-file' })).rejects.toMatchObject({ code: expect.stringMatching(/not_found|forbidden/) });
    // The shape has room for an email; linking one is not wired yet.
    await expect(w.owner.scope.invoke('drive/link-task', { taskId: task.id, kind: 'email', ref: 'msg-1' })).rejects.toThrow(/invalid_value/);
    await w.owner.scope.invoke('drive/link-task', { taskId: task.id, ref: doc.id });
    expect(await w.narrow.scope.invoke('drive/file-tasks', { fileId: doc.id })).toEqual({ tasks: [], canWrite: false });
  });
});
