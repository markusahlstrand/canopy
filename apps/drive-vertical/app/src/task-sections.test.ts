import { describe, expect, it, vi } from 'vitest';
import type { Task } from './api';
import { addDays, today } from './schedule-dates';
import { matches, sectionsOf, showsFromLabel, waiting } from './task-sections';

// The reader's day is their own: these run as someone in Madrid, set before anything formats a date.
vi.hoisted(() => { process.env.TZ = 'Europe/Madrid'; });

const task = (over: Partial<Task> & { id: string }): Task => ({
  title: over.id, notes: '', status: 'needs-action', due: null, assignee: null, showFrom: null, showBefore: null, parentId: null, position: null,
  createdAt: '2026-11-01T00:00:00Z', createdBy: 'p1', updatedAt: '2026-11-01T00:00:00Z', updatedBy: 'p1',
  completedAt: null, completedBy: null, recurrence: null, nextTaskId: null, listId: null, projectId: null, milestone: false, storeType: null, storeId: null, revision: 1, ...over,
});
const WEEK = { showDaysBefore: 7 };
/** Each task's section on the reader's day at `instant`. */
const sectionsAt = (instant: string, tasks: Task[]) =>
  Object.fromEntries(sectionsOf(tasks, today(new Date(instant)), WEEK).flatMap(({ section, tasks: run }) => run.map(t => [t.id, section])));

describe('sections in Europe/Madrid', () => {
  it('runs in Madrid', () => {
    expect(new Date('2026-12-09T23:30:00Z').getHours()).toBe(0);
  });

  it('turns the day at local midnight, not UTC midnight', () => {
    const tasks = [task({ id: 'tomorrow', due: '2026-12-11' }), task({ id: 'today', due: '2026-12-10' }), task({ id: 'edge', due: '2026-12-17' })];
    // 23:59 in Madrid on the 9th is still the 9th, though it is the 10th nowhere yet but east.
    expect(sectionsAt('2026-12-09T22:59:00Z', tasks)).toEqual({ today: 'upcoming', tomorrow: 'upcoming', edge: 'later' });
    // 00:30 in Madrid is the 10th, while UTC is still on the 9th.
    expect(sectionsAt('2026-12-09T23:30:00Z', tasks)).toEqual({ today: 'today', tomorrow: 'upcoming', edge: 'upcoming' });
    expect(sectionsAt('2026-12-10T23:30:00Z', tasks)).toEqual({ today: 'overdue', tomorrow: 'today', edge: 'upcoming' });
  });

  it('counts whole days across the change to summer time', () => {
    // The clocks go forward at 02:00 on 28 March 2027: that day has 23 hours.
    const tasks = [task({ id: 'week', due: '2027-04-03' }), task({ id: 'eight', due: '2027-04-04' })];
    expect(sectionsAt('2027-03-27T22:59:00Z', tasks)).toEqual({ week: 'upcoming', eight: 'later' });
    // Shortly after midnight on the 28th, before the jump, it is the 28th.
    expect(today(new Date('2027-03-27T23:30:00Z'))).toBe('2027-03-28');
    expect(addDays('2027-03-28', 1)).toBe('2027-03-29');
    // 00:30 on the 29th is 22:30 UTC now, an hour earlier than the night before.
    expect(today(new Date('2027-03-28T22:30:00Z'))).toBe('2027-03-29');
    expect(sectionsAt('2027-03-28T22:30:00Z', tasks)).toEqual({ week: 'upcoming', eight: 'upcoming' });
  });

  it('counts whole days across the change back to winter time', () => {
    // Back at 03:00 on 31 October 2027: that day has 25 hours.
    const tasks = [task({ id: 'due', due: '2027-10-31' }), task({ id: 'next', due: '2027-11-07' })];
    expect(today(new Date('2027-10-30T22:30:00Z'))).toBe('2027-10-31');
    expect(sectionsAt('2027-10-30T22:30:00Z', tasks)).toEqual({ due: 'today', next: 'upcoming' });
    // 23:30 on the 31st in winter time is 22:30 UTC: still the 31st.
    expect(sectionsAt('2027-10-31T22:30:00Z', tasks)).toEqual({ due: 'today', next: 'upcoming' });
    expect(sectionsAt('2027-10-31T23:30:00Z', tasks)).toEqual({ due: 'overdue', next: 'upcoming' });
    expect(addDays('2027-10-31', 1)).toBe('2027-11-01');
  });
});

describe('sectionsOf', () => {
  const now = '2026-12-10';
  it('keeps the order each was read in, sections in the order the list shows them', () => {
    const read = [
      task({ id: 'a', due: '2026-12-08' }), task({ id: 'b', due: '2026-12-10' }), task({ id: 'c', due: '2026-12-12' }),
      task({ id: 'd', due: '2026-12-30' }), task({ id: 'e' }), task({ id: 'f', showFrom: '2027-01-01' }), task({ id: 'g', due: '2026-12-13' }),
    ];
    expect(sectionsOf(read, now, WEEK).map(({ section, tasks }) => [section, tasks.map(t => t.id)])).toEqual([
      ['overdue', ['a']], ['today', ['b']], ['upcoming', ['c', 'g']], ['later', ['d', 'f']], ['no-date', ['e']],
    ]);
    expect(sectionsOf([], now, WEEK)).toEqual([]);
  });

  it('says when a waiting task comes into view, and only an open one waits', () => {
    const bill = task({ id: 'bill', due: '2027-01-31' });
    expect(waiting(bill, now, WEEK)).toBe(true);
    expect(waiting({ ...bill, status: 'completed' }, now, WEEK)).toBe(false);
    expect(showsFromLabel(bill, now, WEEK)).toMatch(/^Shows on (24 Jan|Jan 24)$/);
    expect(showsFromLabel({ ...bill, showFrom: '2026-12-11' }, now, WEEK)).toBe('Shows tomorrow');
    // Its own lead time outranks the space's week.
    expect(showsFromLabel({ ...bill, showBefore: 'P3D' }, now, WEEK)).toMatch(/^Shows on (28 Jan|Jan 28)$/);
    expect(showsFromLabel({ ...bill, showBefore: 'P2W' }, now, WEEK)).toMatch(/^Shows on (17 Jan|Jan 17)$/);
    expect(showsFromLabel({ ...bill, showBefore: 'always' }, now, WEEK)).toBeNull();
    expect(waiting({ ...bill, showBefore: 'always' }, now, WEEK)).toBe(false);
  });
});

describe('matches', () => {
  it('finds every word in the title or notes, without case or accents', () => {
    const t = task({ id: 'x', title: 'Betala elräkningen', notes: 'Iberdrola, konto 1234' });
    expect(matches(t, 'elrakningen')).toBe(true);
    expect(matches(t, 'BETALA iberdrola')).toBe(true);
    expect(matches(t, 'betala vatten')).toBe(false);
  });
});
