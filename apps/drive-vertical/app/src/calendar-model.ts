import type { CalendarEvent, EventInput } from './api';
import { addDays, dateAt, instantOf, localDateOf, localTimeOf, viewerTimeZone } from './schedule-dates';

/** The form's fields: dates and wall times in the viewer's zone, whatever kind the event is. */
export interface EventForm { title: string; allDay: boolean; startDate: string; startTime: string; endDate: string; endTime: string; location: string; notes: string }

export function formOf(event: CalendarEvent | undefined, day: string, at = '09:00'): EventForm {
  if (!event) {
    // An hour on from `at` by the clock, into the next day from 23:00. By the clock, not by time
    // passed: the form keeps wall times, and on the night the clocks go back an hour after 01:00
    // would read as 01:00 again.
    const [h, m] = at.split(':').map(Number) as [number, number];
    const end = dateAt(day);
    end.setHours(h + 1, m, 0, 0);
    return { title: '', allDay: false, startDate: day, startTime: at, endDate: localDateOf(end), endTime: localTimeOf(end), location: '', notes: '' };
  }
  if (event.allDay) return { title: event.title, allDay: true, startDate: event.start, startTime: '09:00', endDate: event.end, endTime: '10:00', location: event.location, notes: event.notes };
  const start = new Date(event.start), end = new Date(event.end);
  return { title: event.title, allDay: false, startDate: localDateOf(start), startTime: localTimeOf(start), endDate: localDateOf(end), endTime: localTimeOf(end), location: event.location, notes: event.notes };
}

/** The form as the scope stores it, or why it cannot be one. */
export function inputOf(form: EventForm, edit?: { initial: EventForm; original: CalendarEvent }): EventInput | string {
  const title = form.title.trim();
  if (!title) return 'Give the event a title.';
  if (form.allDay) {
    if (!form.startDate || !form.endDate) return 'Choose the first and last day.';
    if (form.endDate < form.startDate) return 'The last day cannot be before the first.';
    return { title, allDay: true, start: form.startDate, end: form.endDate, location: form.location.trim(), notes: form.notes, timeZone: null };
  }
  if (!form.startDate || !form.startTime || !form.endDate || !form.endTime) return 'Choose when it starts and ends.';
  // Each wall time may occur twice. Only convert the endpoints the user edited.
  const timed = edit && !edit.initial.allDay ? edit : undefined;
  const keepStart = timed && form.startDate === timed.initial.startDate && form.startTime === timed.initial.startTime;
  const keepEnd = timed && form.endDate === timed.initial.endDate && form.endTime === timed.initial.endTime;
  const start = keepStart ? timed.original.start : instantOf(form.startDate, form.startTime);
  const end = keepEnd ? timed.original.end : instantOf(form.endDate, form.endTime);
  const timeZone = keepStart && keepEnd ? timed.original.timeZone : viewerTimeZone();
  if (Date.parse(end) <= Date.parse(start)) return 'The event has to end after it starts.';
  return { title, allDay: false, start, end, location: form.location.trim(), notes: form.notes, timeZone };
}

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
