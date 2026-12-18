import { listedOnItsOwn, MESSAGE_TERM_MAX, type GraphEntity } from '@canopy/scope-drive/spec/model';
import { betterName } from '../../names';
import { dueLabel, formatDay, formatTime, localDateOf } from '../../schedule-dates';
import { matches } from '../../task-labels';
import type { DriveClient } from '../api.generated';

type Answer<K extends keyof DriveClient> = DriveClient[K] extends (...args: never[]) => Promise<infer T> ? T : never;
/** What one space answered: `name` is how a result says where it is. */
export type From<T> = { slug: string; name: string; data: T };
export type Found = {
  documents: From<Answer<'search'>['hits']>[];
  tasks: From<Pick<Answer<'listTasks'>, 'tasks' | 'lists'>>[];
  events: From<Answer<'calendar'>['events']>[];
  entities: From<Answer<'graphEntities'>['entities']>[];
  /** From the person's own inbox, which is not a space they share. */
  conversations: Answer<'searchMessages'>['hits'];
};
export type Page = { path: string; label: string; also?: string[] };

export type Kind = 'page' | 'document' | 'task' | 'event' | 'person' | 'organization' | 'place' | 'conversation';
export type Item = {
  /** Unique over every group, and usable as an element id. */
  id: string;
  kind: Kind;
  title: string;
  detail: string;
  href: string;
  /** The space it opens in, which the shell has to be showing. */
  space?: string;
};
/** `total` is null where the read itself stops at a limit, so that nobody reads it as a count. */
export type Group = { key: string; label: string; items: Item[]; total: number | null };

/** Each group shows this many, so that no kind of result hides the next. */
export const PER_GROUP = 5;
/** Fewer letters than this match nearly everything. */
export const SHORTEST = 2;
/**
 * Which of the two searches by term take this one. Both refuse a term with no word of two characters,
 * as in `R&D`, and messages a long one, which a question can be. A refusal is not a failure to report.
 */
export function accepted(term: string) {
  const word = /[\p{L}\p{N}_]{2}/u.test(term);
  return { documents: word, conversations: word && term.length <= MESSAGE_TERM_MAX };
}
/** What was not searched and why, so that an empty list does not claim more than it knows. */
export function leftOut(term: string, inbox: boolean): string {
  const { documents, conversations } = accepted(term);
  if (!documents) return `Documents${inbox ? ' and conversations' : ''} need a word of at least ${SHORTEST} letters or digits.`;
  return inbox && !conversations ? 'This is too long to search conversations for.' : '';
}

const link = (path: string, query: Record<string, string>) => '/v2/' + path + '?' + new URLSearchParams(query);
const folded = (text: string) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
/** Titles that start with the words first, then those with a word that does. The order is otherwise kept. */
function byTitle(term: string, items: Item[]) {
  const words = folded(term.trim());
  const rank = ({ title }: Item) => {
    const text = folded(title);
    return text.startsWith(words) ? 0 : text.includes(' ' + words) ? 1 : 2;
  };
  return items.map((item) => [rank(item), item] as const).sort((a, b) => a[0] - b[0]).map(([, item]) => item);
}
const entityKinds: Record<GraphEntity['type'], { kind: Kind; label: string }> = {
  Person: { kind: 'person', label: 'Person' },
  Organization: { kind: 'organization', label: 'Organization' },
  Place: { kind: 'place', label: 'Place' },
};

function documents(found: Found): Item[] {
  // Each space ranks its own hits, so they are taken in turn: a busy space does not crowd out the rest.
  const longest = Math.max(0, ...found.documents.map((s) => s.data.length));
  return Array.from({ length: longest }, (_, i) =>
    found.documents.flatMap(({ slug, name, data }) => {
      const file = data[i];
      if (!file) return [];
      const why = file.via === 'content' ? (file.snippet?.trim() ?? 'In the text') : file.via === 'metadata' ? 'In its description or labels' : '';
      return [
        {
          id: `document-${slug}-${file.id}`,
          kind: 'document' as const,
          title: betterName(file),
          detail: [name, why].filter(Boolean).join(' · '),
          href: link('documents', { space: slug, file: file.id }),
          space: slug,
        },
      ];
    }),
  ).flat();
}

function tasks(found: Found, term: string, day: string): Item[] {
  return found.tasks
    .flatMap(({ slug, name, data }) =>
      data.tasks
        .filter((t) => listedOnItsOwn(t) && t.status !== 'completed' && t.status !== 'cancelled' && matches(t, term))
        .map((t) => ({ t, slug, name, list: data.lists.find((l) => l.id === t.listId) })),
    )
    .sort((a, b) => (a.t.due ?? '9').localeCompare(b.t.due ?? '9'))
    .map(({ t, slug, name, list }) => ({
      id: `task-${slug}-${t.id}`,
      kind: 'task',
      title: t.title,
      detail: [name, list?.name, t.due && dueLabel(t.due, day).text].filter(Boolean).join(' · '),
      // Something to buy is on its shopping list, not among the tasks.
      href:
        list?.kind === 'shopping'
          ? link('tasks/lists', { space: slug, id: list.id })
          : link('tasks', { space: slug, task: t.id }),
      space: slug,
    }));
}

function events(found: Found, term: string, day: string): Item[] {
  const rows = found.events.flatMap(({ slug, name, data }) => {
    // Windows that meet both hold an event that spans their border.
    const once = new Map(data.map((e) => [e.id, e]));
    return [...once.values()]
      .filter((e) => matches({ title: e.title + '\n' + e.location, notes: e.notes }, term))
      .map((e) => ({ e, slug, name, date: e.allDay ? e.start.slice(0, 10) : localDateOf(new Date(e.start)) }));
  });
  const coming = rows.filter((r) => r.date >= day).sort((a, b) => a.e.start.localeCompare(b.e.start));
  const past = rows.filter((r) => r.date < day).sort((a, b) => b.e.start.localeCompare(a.e.start));
  return [...coming, ...past].map(({ e, slug, name, date }) => ({
    id: `event-${slug}-${e.id}`,
    kind: 'event',
    title: e.title,
    detail: [formatDay(date) + (e.allDay ? '' : ' ' + formatTime(e.start)), e.location, name].filter(Boolean).join(' · '),
    href: link('calendar/day/' + date, { space: slug, event: e.id }),
    space: slug,
  }));
}

function memory(found: Found, term: string): Item[] {
  return found.entities
    .flatMap(({ slug, name, data }) => data.map((row) => ({ ...row, slug, name })))
    .filter(({ entity }) => matches({ title: entity.name, notes: '' }, term))
    .sort((a, b) => b.documents - a.documents || a.entity.name.localeCompare(b.entity.name))
    .map(({ entity, slug, name }) => ({
      id: `entity-${slug}-${entity.id}`,
      kind: entityKinds[entity.type].kind,
      title: entity.name,
      detail: [entityKinds[entity.type].label, name, entity.status === 'suggested' && 'Suggested'].filter(Boolean).join(' · '),
      href: link('memory/entity', { space: slug, id: entity.id }),
      space: slug,
    }));
}

function conversations(found: Found): Item[] {
  // One row for each conversation, however many of its messages match.
  const threads = new Map<string, Found['conversations'][number]>();
  for (const hit of found.conversations) if (!threads.has(hit.thread_id)) threads.set(hit.thread_id, hit);
  return [...threads.values()].map((hit) => ({
    id: `conversation-${hit.thread_id}`,
    kind: 'conversation',
    title: hit.thread_title ?? hit.excerpt ?? 'Conversation',
    detail: (hit.sender_name ?? 'Someone') + (hit.excerpt ? ': ' + hit.excerpt : ''),
    href: link('inbox', { thread: hit.thread_id }),
  }));
}

/** Every result for a term, grouped by type in a fixed order. A group with nothing in it is left out. */
export function groupResults(term: string, found: Found, pages: Page[], day: string): Group[] {
  const words = term.trim();
  const sections: Item[] = pages
    .filter(
      (p) =>
        !words ||
        folded(p.label).startsWith(folded(words)) ||
        (words.length >= SHORTEST && p.also?.some((name) => folded(name).startsWith(folded(words)))),
    )
    .map((p) => ({ id: 'page-' + p.path, kind: 'page', title: p.label, detail: '', href: p.path === 'my-day' ? '/v2' : '/v2/' + p.path }));
  const all: [string, string, Item[]][] = [['page', 'Go to', sections]];
  if (words.length >= SHORTEST)
    all.push(
      // The index has ranked documents and messages by how well they match.
      ['document', 'Documents', documents(found)],
      ['task', 'Tasks', byTitle(words, tasks(found, words, day))],
      ['event', 'Calendar', byTitle(words, events(found, words, day))],
      ['memory', 'Memory', byTitle(words, memory(found, words))],
      ['conversation', 'Conversations', conversations(found)],
    );
  return all
    .filter(([, , items]) => items.length)
    .map(([key, label, items]) => {
      const shown = key === 'page' ? items : items.slice(0, PER_GROUP);
      const more = items.length > shown.length;
      // Documents are the one type with a page for the rest of its results.
      if (key === 'document' && more)
        shown.push({ id: 'document-all', kind: 'document', title: `All documents with “${words}”`, detail: '', href: link('documents', { q: words }) });
      return { key, label, total: key === 'document' || key === 'conversation' ? null : items.length, items: shown };
    });
}

/**
 * The row Enter acts on: the one picked if it is still there, else the first result. Asking is never
 * picked while a search is running, so an early Enter does not send words meant for search to a model.
 */
export function activeRow(ids: string[], picked: string | null, searching: boolean): string | null {
  if (picked && ids.includes(picked)) return picked;
  const first = ids[0] ?? null;
  return first === ASK && searching ? null : first;
}
export const ASK = 'ask';
export function moved(ids: string[], from: string | null, step: 1 | -1): string | null {
  if (!ids.length) return null;
  const at = from ? ids.indexOf(from) : -1;
  return ids[at < 0 ? (step > 0 ? 0 : ids.length - 1) : (at + step + ids.length) % ids.length]!;
}
