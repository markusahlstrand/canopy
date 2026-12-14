/**
 * A project's timeline: its dated tasks and milestones laid out between its start and target.
 *
 * Kept apart from the page so the arithmetic can be tested without drawing it. A project with no
 * dates still gets an axis: from its earliest dated task (or today) to its latest (or a month on).
 */
import type { Project, Task } from './api';
import { addDays, dateAt, today } from './schedule-dates';

export interface TimelineMark {
  task: Task;
  date: string;
  /** Where it sits on the axis, 0 at the start and 1 at the end. */
  at: number;
  milestone: boolean;
  done: boolean;
}

export interface Timeline {
  from: string;
  to: string;
  /** Whether each end is the project's own date, or one made up from its tasks. */
  fromSet: boolean;
  toSet: boolean;
  /** Dated tasks and milestones, earliest first. */
  marks: TimelineMark[];
  /** Milestones with no date yet: they belong on the timeline but have no place on it. */
  undated: Task[];
  /** Where today is on the axis, or null when it is outside it. */
  today: number | null;
}

const DAY = 86_400_000;
const daysBetween = (a: string, b: string) => Math.round((dateAt(b).getTime() - dateAt(a).getTime()) / DAY);
const finished = (task: Task) => task.status === 'completed' || task.status === 'cancelled';

export function timelineOf(project: Pick<Project, 'startDate' | 'targetDate'>, tasks: readonly Task[], now = today()): Timeline {
  const dated = tasks.filter(t => t.due !== null && t.status !== 'cancelled')
    .sort((a, b) => a.due!.localeCompare(b.due!) || a.title.localeCompare(b.title));
  const first = dated[0]?.due ?? null, last = dated.at(-1)?.due ?? null;
  let from = project.startDate ?? (first !== null && first < now ? first : now);
  let to = project.targetDate ?? (last !== null && last > from ? last : addDays(from, 30));
  // A task outside the project's own dates still shows: the axis stretches to take it.
  if (first !== null && first < from) from = first;
  if (last !== null && last > to) to = last;
  if (to <= from) to = addDays(from, 1);
  const span = daysBetween(from, to);
  const place = (date: string) => Math.min(1, Math.max(0, daysBetween(from, date) / span));
  return {
    from, to,
    fromSet: project.startDate !== null && from === project.startDate,
    toSet: project.targetDate !== null && to === project.targetDate,
    marks: dated.map(task => ({ task, date: task.due!, at: place(task.due!), milestone: task.milestone, done: finished(task) })),
    undated: tasks.filter(t => t.milestone && t.due === null && t.status !== 'cancelled'),
    today: now >= from && now <= to ? place(now) : null,
  };
}
