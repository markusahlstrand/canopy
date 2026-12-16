import { isLocalDate } from '@canopy/scope-drive/spec/model';
import type { CalendarEvent, EventInput } from '../../api';
import { addDays, addMonths, dateAt, monthOf, monthGrid, weekOf } from '../../schedule-dates';
import { Queue, type Change, type Space } from '../data';
import type { EventForm } from '../../calendar-model';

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
export function events(space: Space) {
  return space.queue(
    'calendar',
    () =>
      new Queue<EventChange>(space, async (api, c) => {
        if (!c.input) await api.deleteEvent({ eventId: c.id });
        else if (c.original) await api.updateEvent({ eventId: c.id, revision: c.original.revision, ...c.input });
        else await api.createEvent(c.input);
      }),
  );
}
export function overlay(space: Space, rows: CalendarEvent[]) {
  const pending = events(space).optimistic;
  return [
    ...rows.filter((row) => !pending.some((c) => c.id === row.id)),
    ...pending.flatMap((c) => (c.input ? [{ id: c.id, ...c.input }] : [])),
  ];
}
