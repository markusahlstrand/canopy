import { isLocalDate } from '@canopy/scope-drive/spec/model';
import type { CalendarEvent, EventInput } from '../../api';
import { addDays, addMonths, dateAt, monthOf, monthGrid, weekOf } from '../../schedule-dates';
import { Queue, type Change, type Space, type Result } from '../data';
import { inputOf, type EventForm } from '../../calendar-model';

export const modes = ['day', 'week', 'month', 'year'] as const;
export type Mode = (typeof modes)[number];
export function calendarDate(value: string | undefined, today: string) {
  return value && isLocalDate(value) ? value : today;
}
export function shift(day: string, mode: Mode, direction: number) {
  if (mode === 'day' || mode === 'week') return addDays(day, direction * (mode === 'day' ? 1 : 7));
  const month = addMonths(day, direction * (mode === 'year' ? 12 : 1));
  const last = addDays(addMonths(month, 1), -1);
  return addDays(month, Math.min(dateAt(day).getDate(), dateAt(last).getDate()) - 1);
}
export function daysIn(day: string, mode: Mode) {
  if (mode === 'month') return monthGrid(monthOf(day));
  if (mode === 'week') return weekOf(day);
  return [day];
}
export type EventChange = Change & { original?: CalendarEvent; input?: EventInput; form?: EventForm };
export function eventInput(form: EventForm, initial: EventForm, original?: CalendarEvent): EventInput | string {
  if (
    original &&
    !form.allDay &&
    !initial.allDay &&
    form.startDate === initial.startDate &&
    form.endDate === initial.endDate &&
    form.startTime === initial.startTime &&
    form.endTime === initial.endTime
  ) {
    // Wall time alone cannot identify the second occurrence of a repeated hour.
    const { start, end, timeZone } = original;
    return form.title.trim()
      ? {
          title: form.title.trim(),
          notes: form.notes,
          location: form.location.trim(),
          start,
          end,
          timeZone,
          allDay: false,
        }
      : inputOf(form);
  }
  return inputOf(form);
}

function calendarQueue(space: Space) {
  // Different ranges can refresh independently. Only patch snapshots older than a save.
  const saved = new Map<string, { version: number; event?: CalendarEvent }>();
  const queue = new Queue<EventChange>(space, async (api, c) => {
    let event: CalendarEvent | undefined;
    if (!c.input) await api.deleteEvent({ eventId: c.id });
    else if (c.original) event = await api.updateEvent({ eventId: c.id, revision: c.original.revision, ...c.input });
    else event = await api.createEvent(c.input);
    saved.set(event?.id ?? c.id, { version: space.saveVersion + 1, event });
  });
  return Object.assign(queue, { saved });
}
export function events(space: Space) {
  return space.queue('calendar', () => calendarQueue(space));
}
export function confirmed({ space, data, asOf = 0 }: Result<{ events: CalendarEvent[] }>) {
  if (!data) return [];
  const rows = new Map(data.events.map((e) => [e.id, e]));
  for (const [id, { event, version }] of events(space).saved) {
    if (version <= asOf) continue;
    if (event) rows.set(id, event);
    else rows.delete(id);
  }
  return [...rows.values()];
}
export function overlay(result: Result<{ events: CalendarEvent[] }>) {
  if (!result.data) return [];
  const pending = events(result.space).optimistic;
  return [
    ...confirmed(result).filter((row) => !pending.some((c) => c.id === row.id)),
    ...pending.flatMap((c) => (c.input ? [{ id: c.id, ...c.input }] : [])),
  ];
}
