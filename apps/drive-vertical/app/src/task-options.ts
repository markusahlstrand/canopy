import type { TaskPerson, Task, TaskStatus, TaskList, StoreType, Store, Project, ProjectStatus } from './api';
import { STORE_TYPES, STORE_TYPE_NAMES, type TaskActivity as Entry } from '@canopy/scope-drive/spec/model';
import { dueLabel, formatDay, today } from './schedule-dates';

/** The people a task can go to: the space's, and the caller even before the roster has them. */
export function assignable(people: readonly TaskPerson[], me: string | null): TaskPerson[] {
  return !me || people.some(person => person.principal === me) ? [...people] : [{ principal: me, name: null, email: null }, ...people];
}

/** What to call whoever a task is assigned to; someone who has left the list is still someone. */
export function assigneeName(assignee: string, people: readonly TaskPerson[], me: string | null): string {
  const person = people.find(p => p.principal === assignee);
  return person?.name ?? person?.email ?? (assignee === me ? 'You' : person ? 'Unnamed person' : 'Someone no longer listed');
}


/** What a kind of shop is called on screen. */
export const storeTypeName = (type: string | null): string | null =>
  (type && (STORE_TYPES as readonly string[]).includes(type) ? STORE_TYPE_NAMES[type as StoreType].en : null);

/** Where an item is to be bought, in words: "Only at IKEA", "DIY & hardware", or nothing. */
export function whereToBuy(task: Pick<Task, 'storeType' | 'storeId'>, stores: readonly Store[]): string | null {
  if (task.storeId) return `Only at ${stores.find(s => s.id === task.storeId)?.name ?? 'one store'}`;
  return storeTypeName(task.storeType);
}


/** The board's columns, in order; the status a card dropped on one is given. */
export const BOARD_COLUMNS = [
  { status: 'needs-action', name: 'To do' },
  { status: 'in-process', name: 'In progress' },
  { status: 'completed', name: 'Done' },
] as const satisfies readonly { status: TaskStatus; name: string }[];
export type BoardStatus = (typeof BOARD_COLUMNS)[number]['status'];

/** The column a task is in: a cancelled task is finished too. */
export const boardColumn = (task: Task): BoardStatus => (task.status === 'cancelled' ? 'completed' : task.status);

/** How long a finished task stays in Done before it is only shown on asking. */
export const RECENT_DAYS = 7;
/**
 * Finished within the last week. One ticked off here and not yet saved has no time from the
 * server: it is finished just now. A cancelled task never has one, so it counts from its last change.
 */
export function recentlyDone(task: Task, now: number): boolean {
  const at = task.completedAt ?? (task.status === 'completed' ? null : task.updatedAt);
  return at === null || now - Date.parse(at) <= RECENT_DAYS * 86_400_000;
}


export const STATUS_NAMES: Record<ProjectStatus, string> = { planned: 'Planned', active: 'In progress', paused: 'Paused', done: 'Done' };

/** Active first, then planned, paused and done; by name within each. */
export const STATUS_ORDER: Record<ProjectStatus, number> = { active: 0, planned: 1, paused: 2, done: 3 };
export const sortProjects = <P extends Pick<Project, 'id' | 'name' | 'status'>>(projects: readonly P[]): P[] =>
  [...projects].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));


const LINK = /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/g;
/** The web addresses written in a project's notes, each once. */
export const linksIn = (notes: string): string[] => [...new Set(notes.match(LINK) ?? [])];


/** The stores, the ones picked lately first (newest first), then the rest by name. */
export function storesInOrder(stores: readonly Store[], recent: readonly string[]): Store[] {
  const rank = new Map(recent.map((id, i) => [id, i]));
  return [...stores].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity)
    || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
}


/** "about monthly", in words someone would say about buying something. */
export function rhythmLabel(days: number): string {
  if (days < 1.5) return 'daily';
  if (days <= 10) return `every ${Math.round(days)} days`;
  if (days <= 24) return `every ${Math.round(days / 7)} weeks`;
  if (days <= 45) return 'about monthly';
  if (days <= 300) return `every ${Math.round(days / 30)} months`;
  return 'about yearly';
}


/** Who did something, as the space calls them. */
export const whoOf = (principal: string, people: readonly TaskPerson[], me: string | null) => (principal === me ? 'You' : assigneeName(principal, people, me));

const STATUS_WORDS: Record<string, string> = { 'needs-action': 'To do', 'in-process': 'In progress', completed: 'Done', cancelled: 'Cancelled' };

const day = (date: string | null) => (date ? dueLabel(date, today()).text : null);
const showWords = (value: string | null) => {
  if (value === null) return 'the space’s default';
  if (value === 'always') return 'always';
  const lead = /^P(\d+)([DW])$/.exec(value);
  if (lead) return `${lead[1]} ${lead[2] === 'W' ? 'week' : 'day'}${lead[1] === '1' ? '' : 's'} before it’s due`;
  return `from ${formatDay(value)}`;
};
const repeatWords = (value: string | null) => {
  if (!value) return null;
  const [frequency, interval] = value.split('/');
  return interval === '1' ? frequency! : `every ${interval} ${frequency}`;
};

/** What one entry of the log says happened. */
export function activityText(entry: Entry, people: readonly TaskPerson[], me: string | null, lists: readonly TaskList[]): string {
  const name = (principal: string | null) => (principal ? whoOf(principal, people, me) : null);
  const list = (id: string | null) => (id ? lists.find(l => l.id === id)?.name ?? 'another list' : 'Tasks');
  const quoted = (title: string | null) => `“${title ?? ''}”`;
  switch (entry.kind) {
    case 'changed': switch (entry.field) {
      case 'title': return `renamed it from ${quoted(entry.from)} to ${quoted(entry.to)}`;
      case 'status': return entry.to === 'completed' ? 'marked it as done'
        : entry.from === 'completed' || entry.from === 'cancelled' ? `opened it again (${STATUS_WORDS[entry.to ?? ''] ?? entry.to})`
        : `moved it to ${STATUS_WORDS[entry.to ?? ''] ?? entry.to}`;
      case 'due': return entry.to ? `set it due ${day(entry.to)}${entry.from ? ` (was ${day(entry.from)})` : ''}` : 'took the due date away';
      case 'assignee': return entry.to ? `assigned it to ${name(entry.to) === 'You' ? 'you' : name(entry.to)}` : `took it from ${name(entry.from) ?? 'whoever had it'}`;
      case 'show': return `made it show ${showWords(entry.to)}`;
      case 'list': return `moved it to ${list(entry.to)}`;
      case 'repeat': return entry.to ? `made it repeat ${repeatWords(entry.to)}` : 'stopped it repeating';
      default: return 'changed it';
    }
    case 'note': return 'wrote';
    case 'note-removed': return 'took back a note';
    case 'step-added': return `added the subtask ${quoted(entry.title)}`;
    case 'step-done': return `ticked off ${quoted(entry.title)}`;
    case 'step-reopened': return `opened ${quoted(entry.title)} again`;
    case 'step-removed': return `removed the subtask ${quoted(entry.title)}`;
    case 'steps-reordered': return 'put the subtasks in a new order';
    case 'link-added': return entry.readable ? `linked ${quoted(entry.title)}` : 'linked a document';
    case 'link-removed': return entry.readable ? `unlinked ${quoted(entry.title)}` : 'unlinked a document';
  }
}
