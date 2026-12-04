import { describe, expect, it } from 'vitest';
import { firstHour, placeInDay } from './calendar-time-grid';
import { instantOf } from './schedule-dates';

const timed = (id: string, day: string, from: string, to: string, toDay = day) =>
  ({ id, allDay: false, start: instantOf(day, from), end: instantOf(toDay, to) });

describe('placing a day’s events', () => {
  it('draws an event from its start to its end, in minutes from midnight', () => {
    const [placed] = placeInDay([timed('a', '2026-12-01', '09:00', '10:30')], '2026-12-01');
    expect(placed).toMatchObject({ top: 540, bottom: 630, column: 0, columns: 1 });
  });

  it('leaves out all-day events and events on other days', () => {
    expect(placeInDay([
      { id: 'x', allDay: true, start: '2026-12-01', end: '2026-12-01' },
      timed('y', '2026-12-02', '09:00', '10:00'),
    ], '2026-12-01')).toEqual([]);
  });

  it('puts overlapping events side by side, and gives the width back after them', () => {
    const placed = placeInDay([
      timed('a', '2026-12-01', '09:00', '10:00'),
      timed('b', '2026-12-01', '09:30', '11:00'),
      timed('c', '2026-12-01', '10:00', '10:30'),
      timed('d', '2026-12-01', '13:00', '14:00'),
    ], '2026-12-01');
    const by = Object.fromEntries(placed.map(p => [p.event.id, p]));
    expect(by.a).toMatchObject({ column: 0, columns: 2 });
    expect(by.b).toMatchObject({ column: 1, columns: 2 });
    // Starts when a ends: takes its lane.
    expect(by.c).toMatchObject({ column: 0, columns: 2 });
    expect(by.d).toMatchObject({ column: 0, columns: 1 });
  });

  it('cuts an event that runs past midnight at the day’s edges', () => {
    const party = timed('p', '2026-12-01', '22:00', '02:00', '2026-12-02');
    expect(placeInDay([party], '2026-12-01')[0]).toMatchObject({ top: 1320, bottom: 1440 });
    expect(placeInDay([party], '2026-12-02')[0]).toMatchObject({ top: 0, bottom: 120 });
  });

  it('draws by the clock on the wall on the day the clocks change', () => {
    // Whatever zone the tests run in, an event placed by wall time sits at its wall time.
    for (const day of ['2026-03-29', '2026-10-25', '2026-03-08', '2026-11-01']) {
      expect(placeInDay([timed('d', day, '09:00', '10:00')], day)[0]).toMatchObject({ top: 540, bottom: 600 });
    }
  });

  it('draws a very short event tall enough to click, upwards against midnight', () => {
    expect(placeInDay([timed('s', '2026-12-01', '09:00', '09:05')], '2026-12-01')[0]).toMatchObject({ top: 540, bottom: 560 });
    expect(placeInDay([timed('m', '2026-12-01', '23:59', '00:00', '2026-12-02')], '2026-12-01')[0]).toMatchObject({ top: 1420, bottom: 1440 });
  });
});

describe('where the hours open', () => {
  it('opens a little before now on a range with today, else in the morning', () => {
    expect(firstHour(['2026-12-01'], new Date(2026, 11, 1, 14, 20))).toBe(13);
    expect(firstHour(['2026-12-02'], new Date(2026, 11, 1, 14, 20))).toBe(7);
    expect(firstHour(['2026-12-01'], new Date(2026, 11, 1, 0, 10))).toBe(0);
  });
});
