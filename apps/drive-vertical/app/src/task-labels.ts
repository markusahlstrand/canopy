import { shownFrom, type ShowRule } from '@canopy/scope-drive/spec/model';
import type { Task, TaskSettings } from './api';
import { addDays, formatDay } from './schedule-dates';

/** When a day comes, as a waiting task says it: "Shows tomorrow", "Shows on 12 Jan". */
export function showsOn(day: string, now: string): string {
  return day <= now ? 'Shows now' : day === addDays(now, 1) ? 'Shows tomorrow' : `Shows on ${formatDay(day)}`;
}

/** When a task in Later comes into view, as its row says it. */
export function showsFromLabel(task: ShowRule, now: string, settings: TaskSettings): string | null {
  const from = shownFrom(task, settings.showDaysBefore);
  return from ? showsOn(from, now) : null;
}

/** Words that find a task: its title and notes, without case or accents ("arenden" finds "Ärenden"). */
const folded = (text: string) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
export function matches(task: Pick<Task, 'title' | 'notes'>, query: string): boolean {
  const words = folded(query).split(/\s+/).filter(Boolean);
  const text = folded(`${task.title}\n${task.notes}`);
  return words.every(word => text.includes(word));
}
