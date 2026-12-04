/**
 * The calendar's week and day: a column per day with its hours, as a paper diary or Google
 * Calendar lays them out. All-day events and the tasks due that day sit in a row above the hours;
 * a timed event is a block from its start to its end, side by side with what it overlaps.
 *
 * Hours are the viewer's, as everywhere in the calendar (`schedule-dates.ts`). An event that runs
 * past midnight is a block in each day it touches.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon, cn } from '@canopy/ui';
import type { CalendarEvent, Task } from './api';
import { isPlaceholder } from './pending-writes';
import { SavingMark } from './save-status';
import { addDays, dateAt, formatLongDay, formatTime, localDateOf, touches, weekdayNames } from './schedule-dates';

/** The height of an hour, in pixels: room for a half-hour event's title. */
export const HOUR_PX = 48;
const DAY_MINUTES = 24 * 60;
/** The least a block is drawn as, so a five-minute call is still something to click. */
const MIN_BLOCK_MINUTES = 20;

type Span = Pick<CalendarEvent, 'allDay' | 'start' | 'end'>;
export interface Placed<T> {
  event: T;
  /** Minutes from the day's midnight, as drawn: an event from the day before starts at 0. */
  top: number;
  bottom: number;
  /** Which of `columns` side-by-side lanes it takes, among the events it overlaps. */
  column: number;
  columns: number;
}

/**
 * Where the timed events on `day` are drawn: from and to which minute, and in which lane. Events
 * that overlap share the width; one that overlaps none has all of it.
 */
export function placeInDay<T extends Span>(events: readonly T[], day: string): Placed<T>[] {
  const from = dateAt(day).getTime(), to = dateAt(addDays(day, 1)).getTime();
  // Where the clock on the wall says, as the hour labels, the click targets and the line for now
  // are drawn: on the day the clocks change, 09:00 is still at nine, not eight hours down. What
  // runs past either midnight is cut there.
  const minute = (at: number) => {
    if (at <= from) return 0;
    if (at >= to) return DAY_MINUTES;
    const local = new Date(at);
    return local.getHours() * 60 + local.getMinutes() + local.getSeconds() / 60;
  };
  const placed = events
    .filter(event => !event.allDay && Date.parse(event.start) < to && Date.parse(event.end) > from)
    .map(event => {
      const start = minute(Date.parse(event.start));
      const bottom = Math.min(DAY_MINUTES, Math.max(minute(Date.parse(event.end)), start + MIN_BLOCK_MINUTES));
      // Short up against midnight, it grows upwards instead, so it is still something to click.
      return { event, top: Math.max(0, Math.min(start, bottom - MIN_BLOCK_MINUTES)), bottom, column: 0, columns: 1 };
    })
    // Earliest first, and of two that start together the longer one leftmost.
    .sort((a, b) => a.top - b.top || b.bottom - a.bottom);

  // A cluster is a run of events joined by overlaps; its events share its number of lanes.
  let cluster: Placed<T>[] = [];
  let lanes: number[] = [];
  let clusterEnd = -1;
  const close = () => { for (const p of cluster) p.columns = lanes.length; cluster = []; lanes = []; };
  for (const p of placed) {
    if (p.top >= clusterEnd) { close(); clusterEnd = -1; }
    const free = lanes.findIndex(end => end <= p.top);
    p.column = free === -1 ? lanes.length : free;
    lanes[p.column] = p.bottom;
    cluster.push(p);
    clusterEnd = Math.max(clusterEnd, p.bottom);
  }
  close();
  return placed;
}

/** Where the scroll starts: a little before now on a range with today in it, else at 7 in the morning. */
export function firstHour(days: readonly string[], now: Date): number {
  const today = days.find(day => dateAt(day).toDateString() === now.toDateString());
  return today ? Math.max(0, now.getHours() - 1) : 7;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function TimeGrid({ days, events, tasks, canWrite, saving, onOpenEvent, onNew, onPickDay, renderAllDay }: {
  days: readonly string[];
  events: readonly CalendarEvent[];
  tasks: readonly Task[];
  canWrite: boolean;
  saving: ReadonlySet<string>;
  onOpenEvent: (event: CalendarEvent) => void;
  /** A new event on `day` from the wall time `at`. */
  onNew: (day: string, at: string) => void;
  /** Open one day of a week on its own. */
  onPickDay?: (day: string) => void;
  /** An all-day event or a task due, as the row above the hours shows it: tasks have no time. */
  renderAllDay: (entry: { event: CalendarEvent; day: string } | { task: Task }) => ReactNode;
}) {
  const clock = useNow();
  // Today from the ticking clock, so a calendar left open past midnight moves on to the next day.
  const now = localDateOf(clock);
  const scroller = useRef<HTMLDivElement>(null);
  const names = useMemo(() => weekdayNames(), []);
  // The hours open where the day is, once for each range shown: a scroll of the reader's own stays.
  const opened = days[0]! + days.length;
  useLayoutEffect(() => {
    // A little above the hour, so its label is not cut in half.
    if (scroller.current) scroller.current.scrollTop = Math.max(0, firstHour(days, new Date()) * HOUR_PX - 12);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  const columns = { gridTemplateColumns: `3.5rem repeat(${days.length}, minmax(0, 1fr))` };
  const allDay = days.map(day => ({
    events: events.filter(event => event.allDay && touches(event, day)),
    tasks: tasks.filter(task => task.due === day),
  }));
  const hasAllDay = allDay.some(entries => entries.events.length + entries.tasks.length > 0);
  const label = days.length === 1 ? formatLongDay(days[0]!) : `${formatLongDay(days[0]!)} to ${formatLongDay(days[days.length - 1]!)}`;

  return <div role="group" aria-label={label} className={cn('flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border', days.length > 1 && 'min-w-[560px]')}>
    <div className="grid border-b bg-muted/40" style={columns}>
      <div aria-hidden />
      {days.map(day => {
        const weekday = names[(dateAt(day).getDay() + 6) % 7];
        const inner = <>
          <span className="text-[11px] font-medium uppercase text-muted-foreground">{weekday}</span>
          <span className={cn('grid size-7 place-items-center rounded-full text-sm', day === now && 'bg-primary font-semibold text-primary-foreground')}>{dateAt(day).getDate()}</span>
        </>;
        return <div key={day} className="flex justify-center border-l py-1">
          {onPickDay ? <button type="button" onClick={() => onPickDay(day)} aria-label={`Show ${formatLongDay(day)}`}
            className="flex flex-col items-center rounded-md px-2 hover:bg-accent">{inner}</button>
            : <div className="flex flex-col items-center">{inner}</div>}
        </div>;
      })}
    </div>
    {hasAllDay ? <div className="grid max-h-28 overflow-y-auto border-b" style={columns}>
      <div className="px-1 py-1 text-right text-[11px] text-muted-foreground">All day</div>
      {days.map((day, i) => <div key={day} aria-label={`All day, ${formatLongDay(day)}`} className="flex min-w-0 flex-col gap-0.5 border-l p-0.5">
        {allDay[i]!.events.map(event => <div key={event.id} className="contents">{renderAllDay({ event, day })}</div>)}
        {allDay[i]!.tasks.map(task => <div key={task.id} className="contents">{renderAllDay({ task })}</div>)}
      </div>)}
    </div> : null}
    <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto">
      <div className="grid" style={{ ...columns, height: 24 * HOUR_PX }}>
        <div aria-hidden className="relative">
          {Array.from({ length: 23 }, (_, h) => <span key={h} className="absolute right-1.5 -translate-y-1/2 text-[11px] tabular-nums text-muted-foreground" style={{ top: (h + 1) * HOUR_PX }}>
            {pad(h + 1)}:00
          </span>)}
        </div>
        {days.map(day => <DayColumn key={day} day={day} events={events} canWrite={canWrite} isToday={day === now} clock={clock}
          saving={saving} onOpen={onOpenEvent} onNew={onNew} />)}
      </div>
    </div>
  </div>;
}

function DayColumn({ day, events, canWrite, isToday, clock, saving, onOpen, onNew }: {
  day: string; events: readonly CalendarEvent[]; canWrite: boolean; isToday: boolean; clock: Date; saving: ReadonlySet<string>;
  onOpen: (event: CalendarEvent) => void; onNew: (day: string, at: string) => void;
}) {
  const placed = useMemo(() => placeInDay(events, day), [events, day]);
  const nowAt = isToday ? (clock.getHours() * 60 + clock.getMinutes()) / 60 * HOUR_PX : null;
  return <div role="list" aria-label={formatLongDay(day)} className="relative border-l"
    style={{ backgroundImage: `repeating-linear-gradient(to bottom, transparent 0, transparent ${HOUR_PX - 1}px, var(--color-border) ${HOUR_PX - 1}px, var(--color-border) ${HOUR_PX}px)` }}>
    {canWrite ? Array.from({ length: 24 }, (_, h) => <button key={h} type="button" tabIndex={-1} onClick={() => onNew(day, `${pad(h)}:00`)}
      aria-label={`New event on ${formatLongDay(day)} at ${pad(h)}:00`}
      className="absolute inset-x-0 hover:bg-accent/40" style={{ top: h * HOUR_PX, height: HOUR_PX }} />) : null}
    {placed.map(({ event, top, bottom, column, columns }) => {
      const height = ((bottom - top) / 60) * HOUR_PX;
      const short = height < 34;
      const startsHere = top > 0 || dateAt(day).getTime() <= Date.parse(event.start);
      return <div role="listitem" key={event.id} className="absolute px-px" style={{
        top: (top / 60) * HOUR_PX, height, left: `${(column / columns) * 100}%`, width: `${100 / columns}%`,
      }}>
        <button type="button" disabled={isPlaceholder(event.id)} onClick={() => onOpen(event)}
          title={`${formatTime(event.start)}–${formatTime(event.end)} ${event.title}`}
          className={cn('flex size-full overflow-hidden rounded border-l-2 border-primary bg-primary/15 px-1.5 text-left text-xs hover:bg-primary/25',
            short ? 'items-center gap-1 py-0' : 'flex-col py-0.5')}>
          <span className="min-w-0 truncate font-medium">{event.title}</span>
          <span className="shrink-0 truncate text-muted-foreground">
            {short ? (startsHere ? formatTime(event.start) : '') : `${startsHere ? formatTime(event.start) : '…'}–${formatTime(event.end)}`}
          </span>
          {event.location && !short ? <span className="truncate text-muted-foreground"><Icon name="map-pin" size={11} className="mr-0.5 inline" />{event.location}</span> : null}
          {saving.has(event.id) ? <SavingMark /> : null}
        </button>
      </div>;
    })}
    {nowAt !== null ? <div aria-hidden className="pointer-events-none absolute inset-x-0 z-10 border-t-2 border-destructive" style={{ top: nowAt }}>
      <span className="absolute -left-1 -top-[5px] size-2 rounded-full bg-destructive" />
    </div> : null}
  </div>;
}

/** The time now, moved on each minute, for the line across today. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = () => setNow(new Date());
    // To the next whole minute, then every minute.
    let interval: ReturnType<typeof setInterval> | undefined;
    const first = setTimeout(() => { tick(); interval = setInterval(tick, 60_000); }, 60_000 - (Date.now() % 60_000));
    return () => { clearTimeout(first); clearInterval(interval); };
  }, []);
  return now;
}
