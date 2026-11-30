/**
 * The space's calendar (`drive/calendar` and friends in `@canopy/scope-drive`): a month, Monday
 * first, with the space's events and the open tasks due on each day.
 *
 * A task is not copied into the calendar. It shows on its due date because the calendar reads
 * tasks by date, so changing the date in the list moves it here too.
 *
 * Times are the viewer's: an all-day event sits on its dates for everyone, and a timed event is
 * placed in the zone of whoever is looking.
 *
 * A change shows at once and is saved behind (`pending-writes.ts`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Icon, Input, cn,
} from '@canopy/ui';
import type { CalendarEvent, EventInput, Task } from './api';
import { isPlaceholder, usePatches, useSettled } from './pending-writes';
import { patchEvents, patchTasks, savingScheduleIds, scheduleErrorText, scheduleWrites, type SchedulePatch } from './schedule-writes';
import { SavingMark } from './save-status';
import {
  hasRead, monthsAround, readPeople, refreshCalendar, savedSchedules, spaceKey, unreachable, useRevalidation, useSchedule,
} from './schedule-store';
import { SavedCopyNote } from './saved-copy-note';
import {
  addDays, addMonths, dateAt, eventDays, formatLongDay, formatMonth, formatTime, instantOf, localDateOf, localTimeOf,
  monthGrid, monthOf, today, touches, viewerTimeZone, weekdayNames,
} from './schedule-dates';
import { TaskDialog } from './tasks-view';

/** How many entries a day cell lists before it says how many more there are. */
const CELL_ENTRIES = 3;

type Editing = { kind: 'new'; day: string } | { kind: 'event'; event: CalendarEvent } | { kind: 'task'; task: Task } | { kind: 'day'; day: string };

export function CalendarView({ initialMonth }: { initialMonth?: string } = {}) {
  const [month, setMonth] = useState(() => monthOf(initialMonth ?? today()));
  const saved = useSchedule().spaces.get(spaceKey());
  // Who a task here can be assigned to: asked once, and a calendar without it still opens its tasks.
  useEffect(() => { void readPeople(); }, []);
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const days = useMemo(() => monthGrid(month), [month]);
  const reads = useRef(0);

  const reload = useCallback(async () => {
    const read = ++reads.current;
    try {
      await refreshCalendar({ from: days[0]!, to: addDays(days[days.length - 1]!, 1) });
      if (read !== reads.current) return;
      setOffline(false);
      setError(null);
      // The months either side, so the arrows open on something already here.
      const near = monthsAround(month);
      if (!hasRead(savedSchedules().spaces.get(spaceKey()), near)) void refreshCalendar(near).catch(() => {});
    } catch (e) {
      if (read !== reads.current) return;
      setOffline(unreachable(e));
      if (!unreachable(e)) setError(scheduleErrorText(e, 'event'));
    }
  }, [days, month]);
  useEffect(() => { void reload(); }, [reload]);
  useRevalidation(reload, offline);

  const patches = usePatches<SchedulePatch>('schedule');
  // This device's copy with the unsaved changes over it.
  const data = useMemo(() => saved && {
    // Not offered for changes while "All spaces" last failed to read it and nothing has since.
    canWrite: saved.canWrite && !saved.unread,
    events: patchEvents(saved.events, patches),
    // The calendar shows open tasks only, so one just finished or cancelled leaves it.
    tasks: patchTasks(saved.due, patches).filter(task => task.status !== 'completed' && task.status !== 'cancelled'),
  }, [saved, patches]);
  const saving = useMemo(() => savingScheduleIds(patches), [patches]);
  useSettled<SchedulePatch>('schedule', () => { void reload(); });

  const canWrite = data?.canWrite ?? false;
  const now = today();
  const entriesOn = (day: string) => ({
    events: (data?.events ?? []).filter(event => touches(event, day))
      // All-day first, then by time: the order a day is read in.
      .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start)),
    tasks: (data?.tasks ?? []).filter(task => task.due === day),
  });
  /** Close the dialog and save what it asked for behind it. */
  const save = (change: () => Promise<unknown>) => { setEditing(null); setError(null); void change(); };

  return <section aria-label="Calendar" className="flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border bg-card">
    <header className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
      <Icon name="calendar" size={18} />
      <h2 className="min-w-0 flex-1 truncate font-medium" aria-live="polite">{formatMonth(month)}</h2>
      <Button size="sm" variant="outline" onClick={() => setMonth(monthOf(now))}>Today</Button>
      <Button size="icon" variant="ghost" aria-label="Previous month" onClick={() => setMonth(addMonths(month, -1))}><Icon name="chevron-left" size={16} /></Button>
      <Button size="icon" variant="ghost" aria-label="Next month" onClick={() => setMonth(addMonths(month, 1))}><Icon name="chevron-right" size={16} /></Button>
      {canWrite ? <Button size="sm" onClick={() => setEditing({ kind: 'new', day: month === monthOf(now) ? now : month })}><Icon name="plus" size={15} /> New event</Button> : null}
    </header>
    {error ? <p role="alert" className="mx-4 mt-3 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p> : null}
    {offline ? <SavedCopyNote onRetry={() => void reload()}>
      {hasRead(saved, { from: month, to: addMonths(month, 1) })
        ? 'Showing the calendar saved on this device. Changes can’t be saved until the server answers.'
        : 'This month isn’t saved on this device, so it may be missing events.'}
    </SavedCopyNote> : null}
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-2">
      {/* Six weeks share the height there is, down to a row that still fits two entries. */}
      <div role="grid" aria-label={formatMonth(month)} className="grid min-h-0 min-w-[560px] flex-1 grid-cols-7 grid-rows-[auto_repeat(6,minmax(4.5rem,1fr))] overflow-hidden rounded-md border">
        <div role="row" className="contents">
          {weekdayNames().map(name => <div key={name} role="columnheader" className="border-b bg-muted/40 px-2 py-1 text-xs font-medium text-muted-foreground">{name}</div>)}
        </div>
        {Array.from({ length: 6 }, (_, week) => <div key={week} role="row" className="contents">
          {days.slice(week * 7, week * 7 + 7).map(day => {
            const { events, tasks } = entriesOn(day);
            const entries = events.length + tasks.length;
            const shown = { events: events.slice(0, CELL_ENTRIES), tasks: tasks.slice(0, Math.max(0, CELL_ENTRIES - events.length)) };
            const outside = monthOf(day) !== month;
            return <div key={day} role="gridcell" aria-label={formatLongDay(day)}
              className={cn('group relative flex min-h-0 flex-col gap-0.5 overflow-hidden border-b border-r p-1 [&:nth-child(7n)]:border-r-0', outside && 'bg-muted/30')}>
              <div className="flex items-center justify-between">
                <button type="button" onClick={() => setEditing({ kind: 'day', day })} aria-label={`Show ${formatLongDay(day)}`}
                  className={cn('grid size-6 place-items-center rounded-full text-xs', day === now ? 'bg-primary font-semibold text-primary-foreground' : outside ? 'text-muted-foreground' : '')}>
                  {dateAt(day).getDate()}
                </button>
                {canWrite ? <button type="button" onClick={() => setEditing({ kind: 'new', day })} aria-label={`New event on ${formatLongDay(day)}`}
                  className="grid size-6 place-items-center rounded text-muted-foreground opacity-0 hover:bg-accent focus:opacity-100 group-hover:opacity-100"><Icon name="plus" size={13} /></button> : null}
              </div>
              {shown.events.map(event => <EventChip key={event.id} event={event} day={day} saving={saving.has(event.id)} onOpen={() => setEditing({ kind: 'event', event })} />)}
              {shown.tasks.map(task => <TaskChip key={task.id} task={task} saving={saving.has(task.id)} onOpen={() => setEditing({ kind: 'task', task })} />)}
              {entries > CELL_ENTRIES ? <button type="button" onClick={() => setEditing({ kind: 'day', day })} className="px-1 text-left text-xs text-muted-foreground hover:underline">
                {entries - CELL_ENTRIES} more
              </button> : null}
            </div>;
          })}
        </div>)}
      </div>
    </div>

    {editing?.kind === 'new' ? <EventDialog day={editing.day} canWrite={canWrite} onClose={() => setEditing(null)}
      onSave={input => save(() => scheduleWrites.addEvent(input))} /> : null}
    {editing?.kind === 'event' ? <EventDialog event={editing.event} canWrite={canWrite} onClose={() => setEditing(null)}
      onSave={input => save(() => scheduleWrites.changeEvent(editing.event, input))}
      onDelete={() => save(() => scheduleWrites.removeEvent(editing.event))} /> : null}
    {editing?.kind === 'task' ? <TaskDialog task={editing.task} canWrite={canWrite} people={saved?.people ?? []} me={saved?.me ?? null} onClose={() => setEditing(null)}
      onSave={change => save(() => scheduleWrites.changeTask(editing.task, change))}
      onDelete={() => save(() => scheduleWrites.removeTask(editing.task))} /> : null}
    {editing?.kind === 'day' ? <DayDialog day={editing.day} {...entriesOn(editing.day)} canWrite={canWrite} onClose={() => setEditing(null)}
      onOpen={next => setEditing(next)} /> : null}
  </section>;
}

function EventChip({ event, day, saving, onOpen }: { event: CalendarEvent; day: string; saving: boolean; onOpen: () => void }) {
  const { first } = eventDays(event);
  const time = !event.allDay && first === day ? `${formatTime(event.start)} ` : '';
  return <button type="button" disabled={isPlaceholder(event.id)} onClick={onOpen} title={event.title}
    className={cn('flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-left text-xs',
      event.allDay ? 'bg-primary/15 text-foreground hover:bg-primary/25' : 'hover:bg-accent')}>
    <span className="min-w-0 flex-1 truncate">{time ? <span className="text-muted-foreground">{time}</span> : null}{event.title}</span>
    {saving ? <SavingMark /> : null}
  </button>;
}

function TaskChip({ task, saving, onOpen }: { task: Task; saving: boolean; onOpen: () => void }) {
  return <button type="button" disabled={isPlaceholder(task.id)} onClick={onOpen} title={`Task due: ${task.title}`}
    className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-left text-xs hover:bg-accent">
    <Icon name="check-square" size={12} className="shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 truncate">{task.title}</span>
    {saving ? <SavingMark /> : null}
  </button>;
}

/** Everything on one day, when the cell has no room for it. */
function DayDialog({ day, events, tasks, canWrite, onClose, onOpen }: {
  day: string; events: CalendarEvent[]; tasks: Task[]; canWrite: boolean; onClose: () => void; onOpen: (next: Editing) => void;
}) {
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="sm:max-w-sm">
      <DialogHeader><DialogTitle>{formatLongDay(day)}</DialogTitle>
        <DialogDescription>{events.length + tasks.length === 0 ? 'Nothing planned.' : `${events.length} ${events.length === 1 ? 'event' : 'events'}, ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'} due.`}</DialogDescription></DialogHeader>
      <ul className="flex flex-col gap-1">
        {events.map(event => <li key={event.id}><button type="button" disabled={isPlaceholder(event.id)} onClick={() => onOpen({ kind: 'event', event })} className="flex w-full gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent">
          <span className="w-12 shrink-0 text-muted-foreground">{event.allDay ? 'All day' : eventDays(event).first === day ? formatTime(event.start) : '…'}</span>
          <span className="min-w-0 flex-1 truncate">{event.title}</span></button></li>)}
        {tasks.map(task => <li key={task.id}><button type="button" disabled={isPlaceholder(task.id)} onClick={() => onOpen({ kind: 'task', task })} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-accent">
          <Icon name="check-square" size={14} className="w-12 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 truncate">{task.title}</span></button></li>)}
      </ul>
      <DialogFooter>
        <Button variant="outline" size="sm" onClick={onClose}>Close</Button>
        {canWrite ? <Button size="sm" onClick={() => onOpen({ kind: 'new', day })}><Icon name="plus" size={15} /> New event</Button> : null}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** The form's fields: dates and wall times in the viewer's zone, whatever kind the event is. */
interface EventForm { title: string; allDay: boolean; startDate: string; startTime: string; endDate: string; endTime: string; location: string; notes: string }

export function formOf(event: CalendarEvent | undefined, day: string): EventForm {
  if (!event) return { title: '', allDay: false, startDate: day, startTime: '09:00', endDate: day, endTime: '10:00', location: '', notes: '' };
  if (event.allDay) return { title: event.title, allDay: true, startDate: event.start, startTime: '09:00', endDate: event.end, endTime: '10:00', location: event.location, notes: event.notes };
  const start = new Date(event.start), end = new Date(event.end);
  return { title: event.title, allDay: false, startDate: localDateOf(start), startTime: localTimeOf(start), endDate: localDateOf(end), endTime: localTimeOf(end), location: event.location, notes: event.notes };
}

/** The form as the scope stores it, or why it cannot be one. */
export function inputOf(form: EventForm): EventInput | string {
  const title = form.title.trim();
  if (!title) return 'Give the event a title.';
  if (form.allDay) {
    if (!form.startDate || !form.endDate) return 'Choose the first and last day.';
    if (form.endDate < form.startDate) return 'The last day cannot be before the first.';
    return { title, allDay: true, start: form.startDate, end: form.endDate, location: form.location.trim(), notes: form.notes, timeZone: null };
  }
  if (!form.startDate || !form.startTime || !form.endDate || !form.endTime) return 'Choose when it starts and ends.';
  const start = instantOf(form.startDate, form.startTime), end = instantOf(form.endDate, form.endTime);
  if (Date.parse(end) <= Date.parse(start)) return 'The event has to end after it starts.';
  return { title, allDay: false, start, end, location: form.location.trim(), notes: form.notes, timeZone: viewerTimeZone() };
}

function EventDialog({ event, day, canWrite, onClose, onSave, onDelete }: {
  event?: CalendarEvent; day?: string; canWrite: boolean; onClose: () => void; onSave: (input: EventInput) => void; onDelete?: () => void;
}) {
  const [initial] = useState(() => formOf(event, day ?? today()));
  const [form, setForm] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof EventForm>(key: K, value: EventForm[K]) => { setForm(f => {
    const next = { ...f, [key]: value };
    // Moving the start carries the end along, so a one-hour meeting stays one hour.
    if (key === 'startDate' && f.endDate < String(value)) next.endDate = String(value);
    return next;
  }); setError(null); };
  const save = () => {
    if (!canWrite) return;
    const input = inputOf(form);
    if (typeof input === 'string') { setError(input); return; }
    if (event && JSON.stringify(form) === JSON.stringify(initial)) onClose();
    else onSave(input);
  };
  const readOnly = !canWrite;
  const field = 'block space-y-1 text-sm';
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{event ? (canWrite ? 'Edit event' : 'Event') : 'New event'}</DialogTitle>
        <DialogDescription>{event && !event.allDay && event.timeZone && event.timeZone !== viewerTimeZone() ? `Planned in ${event.timeZone}; shown in your time.` : 'Everyone in this space sees this event.'}</DialogDescription>
      </DialogHeader>
      <form onSubmit={e => { e.preventDefault(); save(); }} className="space-y-3">
        <label className={field}><span className="font-medium">Title</span>
          <Input autoFocus value={form.title} onChange={e => set('title', e.currentTarget.value)} maxLength={500} disabled={readOnly} /></label>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={form.allDay} onCheckedChange={value => set('allDay', value === true)} disabled={readOnly} aria-label="All day" /> All day
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className={field}><span className="font-medium">{form.allDay ? 'First day' : 'Starts'}</span>
            <Input type="date" value={form.startDate} onChange={e => set('startDate', e.currentTarget.value)} disabled={readOnly} aria-label="Start date" /></label>
          {form.allDay ? <span /> : <label className={field}><span className="font-medium sr-only">Start time</span>
            <Input type="time" value={form.startTime} onChange={e => set('startTime', e.currentTarget.value)} disabled={readOnly} aria-label="Start time" className="mt-6" /></label>}
          <label className={field}><span className="font-medium">{form.allDay ? 'Last day' : 'Ends'}</span>
            <Input type="date" value={form.endDate} onChange={e => set('endDate', e.currentTarget.value)} disabled={readOnly} aria-label="End date" /></label>
          {form.allDay ? <span /> : <label className={field}><span className="font-medium sr-only">End time</span>
            <Input type="time" value={form.endTime} onChange={e => set('endTime', e.currentTarget.value)} disabled={readOnly} aria-label="End time" className="mt-6" /></label>}
        </div>
        <label className={field}><span className="font-medium">Location</span>
          <Input value={form.location} onChange={e => set('location', e.currentTarget.value)} maxLength={500} disabled={readOnly} /></label>
        <label className={field}><span className="font-medium">Notes</span>
          <textarea value={form.notes} onChange={e => set('notes', e.currentTarget.value)} maxLength={10_000} rows={3} disabled={readOnly}
            className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50" /></label>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <DialogFooter className="gap-2 sm:justify-between">
          {event && canWrite ? <Button type="button" variant="outline" size="sm" onClick={onDelete}><Icon name="trash" size={14} /> Delete</Button> : <span />}
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>{canWrite ? 'Cancel' : 'Close'}</Button>
            {canWrite ? <Button type="submit" size="sm">Save</Button> : null}
          </div>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
