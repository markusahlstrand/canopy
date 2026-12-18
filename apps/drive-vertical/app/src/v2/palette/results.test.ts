import { describe, expect, it } from 'vitest';
import { accepted, activeRow, ASK, groupResults, leftOut, moved, PER_GROUP, type Found } from './results';

// Invented spaces, files, people and events.
const day = '2026-06-16';
const none: Found = { documents: [], tasks: [], events: [], entities: [], conversations: [] };
const in_ = <T,>(slug: string, data: T) => ({ slug, name: slug === 'home' ? 'Home' : 'Studio', data });
const file = (id: string, name: string, over = {}) => ({ id, name, via: 'name', snippet: null, suggested_name: null, pinned_name: null, original_name: null, ...over });
const task = (id: string, title: string, over = {}) => ({ id, title, notes: '', status: 'needs-action', due: null, parentId: null, assignee: null, listId: null, ...over });
const event = (id: string, title: string, start: string, over = {}) => ({ id, title, notes: '', location: '', allDay: false, start, end: start, ...over });
const entity = (id: string, name: string, type = 'Person', documents = 1) => ({ entity: { id, name, type, status: 'accepted' }, documents });
const find = (term: string, found: object, pages = [] as { path: string; label: string }[]) => groupResults(term, { ...none, ...found } as Found, pages, day);
const titles = (groups: ReturnType<typeof find>, key: string) => groups.find((g) => g.key === key)?.items.map((i) => i.title);

describe('grouping results', () => {
  it('groups by type in one order, says where each is, and links to where it opens', () => {
    const groups = find('print', {
      conversations: [{ message_id: 'm', thread_id: 't1', thread_title: 'Print run', sender_name: 'Sam Sample', excerpt: 'print is late' }],
      entities: [in_('studio', [entity('p1', 'Birch Print', 'Organization')])],
      events: [in_('studio', [event('e1', 'Print check', '2026-06-18T10:00:00')])],
      tasks: [in_('studio', { tasks: [task('1', 'Send print proofs', { due: day })], lists: [] })],
      documents: [in_('studio', [file('f1', 'Print order.pdf')])],
    });
    expect(groups.map((g) => g.label)).toEqual(['Documents', 'Tasks', 'Calendar', 'Memory', 'Conversations']);
    expect(groups.flatMap((g) => g.items.map((i) => i.href))).toEqual([
      '/v2/documents?space=studio&file=f1',
      '/v2/tasks?space=studio&task=1',
      '/v2/calendar/day/2026-06-18?space=studio&event=e1',
      '/v2/memory/entity?space=studio&id=p1',
      '/v2/inbox?thread=t1',
    ]);
    expect(groups.map((g) => g.items[0]!.detail)).toEqual([
      'Studio', 'Studio · Today', expect.stringContaining('10:00 · Studio'), 'Organization · Studio', 'Sam Sample: print is late',
    ]);
    // Rows keep their own ids even when two spaces use the same one.
    const twice = find('milk', { tasks: ['home', 'studio'].map((s) => in_(s, { tasks: [task('1', 'Buy milk')], lists: [] })) });
    expect(new Set(twice[0]!.items.map((i) => i.id)).size).toBe(2);
  });

  it('takes documents from each space in turn, and offers the rest where there is more', () => {
    const many = (slug: string) => in_(slug, Array.from({ length: 4 }, (_, i) => file(slug + i, `${slug} lease ${i}`)));
    const [group] = find('lease', { documents: [many('home'), many('studio')] });
    expect(group!.items.slice(0, PER_GROUP).map((i) => i.title)).toEqual(['home lease 0', 'studio lease 0', 'home lease 1', 'studio lease 1', 'home lease 2']);
    expect(group!.items.at(-1)).toMatchObject({ title: 'All documents with “lease”', href: '/v2/documents?q=lease' });
    // The index stops at a limit, so its length is not a count to show.
    expect(group!.total).toBeNull();
  });

  it('finds open tasks whatever the accents, best title first, and sends shopping to its list', () => {
    const groups = find('arenden', {
      tasks: [in_('home', {
        tasks: [
          task('1', 'Lista på ärenden', { due: '2026-06-01' }),
          task('2', 'Ärenden på stan'),
          task('3', 'Ärenden förra veckan', { status: 'completed' }),
          task('4', 'Ring', { notes: 'om ärenden', listId: 's' }),
          task('5', 'Ärenden som ett steg', { parentId: '1' }),
        ],
        lists: [{ id: 's', name: 'Groceries', kind: 'shopping' }],
      })],
    });
    expect(titles(groups, 'task')).toEqual(['Ärenden på stan', 'Lista på ärenden', 'Ring']);
    expect(groups[0]!.items.at(-1)).toMatchObject({ href: '/v2/tasks/lists?space=home&id=s', detail: 'Home · Groceries' });
  });

  it('puts what is coming before what has been, and an event in two windows once', () => {
    const groups = find('swim', {
      events: [in_('home', [
        event('past', 'Swim A', '2026-06-01T08:00:00'), event('older', 'Swim B', '2026-05-01T08:00:00'),
        event('later', 'Swim D', '2026-07-01', { allDay: true }), event('next', 'Swim C', '2026-06-17T08:00:00'), event('next', 'Swim C', '2026-06-17T08:00:00'),
      ])],
    });
    expect(titles(groups, 'event')).toEqual(['Swim C', 'Swim D', 'Swim A', 'Swim B']);
    expect(groups[0]!.items[1]!.href).toContain('/day/2026-07-01?');
  });

  it('shows a conversation once, and counts what a group leaves out', () => {
    const hit = (n: number, thread: string) => ({ message_id: 'm' + n, thread_id: thread, thread_title: null, sender_name: null, excerpt: 'drip ' + n });
    const groups = find('drip', {
      conversations: [hit(1, 'a'), hit(2, 'a'), hit(3, 'b')],
      entities: [in_('home', Array.from({ length: 8 }, (_, i) => entity('p' + i, 'Drip ' + i)))],
    });
    expect(titles(groups, 'conversation')).toEqual(['drip 1', 'drip 3']);
    expect(groups.find((g) => g.key === 'memory')).toMatchObject({ total: 8, items: { length: PER_GROUP } });
  });

  it('finds a page by what is on it, from two letters', () => {
    const pages = [{ path: 'connections', label: 'Connections', also: ['GitHub', 'a3doc'] }];
    expect(find('git', {}, pages)[0]!.items.map((i) => i.href)).toEqual(['/v2/connections']);
    expect(find('A3', {}, pages)[0]!.items).toHaveLength(1);
    expect(find('g', {}, pages)).toEqual([]);
    expect(find('hub', {}, pages)).toEqual([]);
  });
  it('offers the pages before anything is typed, and searches nothing for a single letter', () => {
    const pages = [{ path: 'my-day', label: 'My Day' }, { path: 'calendar', label: 'Calendar' }];
    expect(find('', {}, pages)[0]!.items.map((i) => i.href)).toEqual(['/v2', '/v2/calendar']);
    const one = find('c', { documents: [in_('home', [file('f', 'c')])] }, pages);
    expect(one.map((g) => g.label)).toEqual(['Go to']);
    expect(find('zzz', {}, pages)).toEqual([]);
  });
});

describe('what a search by term takes', () => {
  it('needs a word of two characters, whatever is around it', () => {
    for (const term of ['TV', 'my TV', 'år', 'A4', 'R&D 42']) expect(accepted(term)).toEqual({ documents: true, conversations: true });
    for (const term of ['R&D', 'a b', '--', 'C++']) expect(accepted(term)).toEqual({ documents: false, conversations: false });
    expect(leftOut('TV', true)).toBe('');
    expect(leftOut('R&D', false)).toBe('Documents need a word of at least 2 letters or digits.');
    expect(leftOut('R&D', true)).toContain('Documents and conversations');
  });
  it('asks messages for at most 200 characters, and says so only to someone who has an inbox', () => {
    expect(accepted('w'.repeat(200)).conversations).toBe(true);
    expect(accepted('w'.repeat(201))).toEqual({ documents: true, conversations: false });
    expect(leftOut('w'.repeat(201), true)).toBe('This is too long to search conversations for.');
    expect(leftOut('w'.repeat(201), false)).toBe('');
  });
});

describe('moving through results', () => {
  it('acts on the first result, and on asking only once the search has found nothing', () => {
    expect(activeRow(['a', 'b', ASK], null, true)).toBe('a');
    expect(activeRow([ASK], null, true)).toBeNull();
    expect(activeRow([ASK], null, false)).toBe(ASK);
    expect(activeRow([ASK], ASK, true)).toBe(ASK);
    // A pick that is no longer among the results falls back to the first.
    expect(activeRow(['a', ASK], 'gone', false)).toBe('a');
  });
  it('goes round at both ends', () => {
    expect(moved(['a', 'b'], 'b', 1)).toBe('a');
    expect(moved(['a', 'b'], 'a', -1)).toBe('b');
    expect(moved(['a', 'b'], null, 1)).toBe('a');
    expect(moved([], null, 1)).toBeNull();
  });
});
