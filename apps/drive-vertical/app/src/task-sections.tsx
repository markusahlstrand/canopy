/**
 * A to-do list in sections, the way Things, OmniFocus and Todoist read one: Overdue, Today,
 * Upcoming, Later and No date (`taskSection` in `@canopy/scope-drive` holds the rule).
 *
 * Later is what is not due to be seen yet: a bill due next month, until a week before it is due
 * (the space's `showDaysBefore`), or until the day a task was told to show from. It stays folded
 * away as a count, and opens on asking. Nothing in it is gone: a search opens it.
 *
 * "Today" is the reader's own day, in their own zone (`schedule-dates.ts`): a due date is a local
 * date, so a task due tomorrow is Upcoming until local midnight, wherever the space was made.
 */
import { useState, type ReactNode } from 'react';
import { DEFAULT_TASK_SETTINGS, MAX_SHOW_DAYS_BEFORE, shownFrom, taskSection, TASK_SECTIONS, type TaskSection } from '@canopy/scope-drive/spec/model';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Icon, Input, cn } from '@canopy/ui';
import type { Task, TaskSettings } from './api';
import { addDays, formatDay } from './schedule-dates';

export const SECTION_NAMES: Record<TaskSection, string> = {
  overdue: 'Overdue', today: 'Today', upcoming: 'Upcoming', later: 'Later', 'no-date': 'No date',
};

/** A space's settings as read, or the defaults while none have been. */
export const settingsOr = (settings: TaskSettings | null | undefined): TaskSettings => settings ?? DEFAULT_TASK_SETTINGS;

/** The open tasks by section, in the order the list shows them; each keeps the order it was read in. Empty sections are left out. */
export function sectionsOf(tasks: readonly Task[], now: string, settings: TaskSettings): { section: TaskSection; tasks: Task[] }[] {
  const by = new Map<TaskSection, Task[]>(TASK_SECTIONS.map(section => [section, []]));
  for (const task of tasks) by.get(taskSection(task, now, settings))!.push(task);
  return TASK_SECTIONS.flatMap(section => (by.get(section)!.length ? [{ section, tasks: by.get(section)! }] : []));
}

/** Whether a task waits in Later on `now`: not finished, and not due to be seen yet. */
export const waiting = (task: Task, now: string, settings: TaskSettings): boolean =>
  (task.status === 'needs-action' || task.status === 'in-process') && taskSection(task, now, settings) === 'later';

/** When a day comes, as a waiting task says it: "Shows tomorrow", "Shows on 12 Jan". */
export function showsOn(day: string, now: string): string {
  return day <= now ? 'Shows now' : day === addDays(now, 1) ? 'Shows tomorrow' : `Shows on ${formatDay(day)}`;
}

/** When a task in Later comes into view, as its row says it. */
export function showsFromLabel(task: Task, now: string, settings: TaskSettings): string | null {
  const from = shownFrom(task, settings.showDaysBefore);
  return from ? showsOn(from, now) : null;
}

/** Words that find a task: its title and notes, without case or accents ("arenden" finds "Ärenden"). */
const folded = (text: string) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
export function matches(task: Task, query: string): boolean {
  const words = folded(query).split(/\s+/).filter(Boolean);
  const text = folded(`${task.title}\n${task.notes}`);
  return words.every(word => text.includes(word));
}

/**
 * One space's open tasks in sections. `rows` draws a run of tasks as the list draws them;
 * `later` says whether Later is open, and `onSettings` (for someone who may change it) offers the
 * space's "how far ahead" from inside it.
 */
export function TaskSections({ tasks, now, settings, later, onLater, rows, onSettings }: {
  tasks: readonly Task[]; now: string; settings: TaskSettings;
  later: boolean; onLater: (open: boolean) => void;
  rows: (tasks: Task[], section: TaskSection) => ReactNode;
  onSettings?: () => void;
}) {
  const sections = sectionsOf(tasks, now, settings);
  const ahead = settings.showDaysBefore;
  return <>
    {sections.every(({ section }) => section === 'later') ? <p className="px-2 pb-1 pt-3 text-sm text-muted-foreground">Nothing due right now.</p> : null}
    {sections.map(({ section, tasks: run }) => section === 'later'
      ? <section key={section} aria-label={SECTION_NAMES.later} className="pt-2">
        <h3 className="px-1">
          <button type="button" aria-expanded={later} onClick={() => onLater(!later)}
            className="inline-flex items-center gap-1 rounded-md px-1 py-1 text-xs font-medium uppercase tracking-wide text-muted-foreground hover:bg-accent hover:text-foreground">
            <Icon name={later ? 'chevron-down' : 'chevron-right'} size={14} />
            Later · {run.length}
          </button>
        </h3>
        {later ? <>
          <p className="flex flex-wrap items-center gap-x-2 px-2 pb-1 text-xs text-muted-foreground">
            {`Tasks show up ${ahead === 0 ? 'on the day they’re due' : `${ahead} ${ahead === 1 ? 'day' : 'days'} before they’re due`}, unless a task says otherwise.`}
            {onSettings ? <button type="button" onClick={onSettings} className="underline underline-offset-2 hover:text-foreground">Change</button> : null}
          </p>
          {rows(run, section)}
        </> : null}
      </section>
      : <section key={section} aria-label={SECTION_NAMES[section]}>
        <h3 className={cn('px-2 pb-1 pt-3 text-xs font-medium uppercase tracking-wide', section === 'overdue' ? 'text-destructive' : 'text-muted-foreground')}>
          {SECTION_NAMES[section]}
        </h3>
        {rows(run, section)}
      </section>)}
  </>;
}

/** How many days before it is due a space shows a task. */
export function ShowAheadDialog({ settings, spaceName, onClose, onSave }: {
  settings: TaskSettings; spaceName?: string; onClose: () => void; onSave: (settings: TaskSettings) => void;
}) {
  const [days, setDays] = useState(String(settings.showDaysBefore));
  const value = Number(days);
  const valid = days.trim() !== '' && Number.isInteger(value) && value >= 0 && value <= MAX_SHOW_DAYS_BEFORE;
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="sm:max-w-sm">
      <DialogHeader>
        <DialogTitle>When tasks show up</DialogTitle>
        <DialogDescription>For everyone in {spaceName ?? 'this space'}. A task with its own “show from” date keeps it.</DialogDescription>
      </DialogHeader>
      <form noValidate onSubmit={e => { e.preventDefault(); if (valid) onSave({ showDaysBefore: value }); }} className="space-y-3">
        <label className="flex flex-wrap items-center gap-2 text-sm">Show a task
          <Input type="number" min={0} max={MAX_SHOW_DAYS_BEFORE} value={days} onChange={e => setDays(e.currentTarget.value)}
            aria-label="Days before due" className="w-20" autoFocus />
          days before it’s due</label>
        <p className="text-sm text-muted-foreground">Upcoming holds what is due in that time; anything due further out waits in Later.</p>
        {!valid ? <p role="alert" className="text-sm text-destructive">{`Pick 0 to ${MAX_SHOW_DAYS_BEFORE} days.`}</p> : null}
        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>Cancel</Button>
          <Button type="submit" size="sm" disabled={!valid}>Save</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
