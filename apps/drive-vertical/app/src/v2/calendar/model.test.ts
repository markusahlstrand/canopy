import { expect, it } from 'vitest';
import { calendarDate, shift, daysIn } from './model';
it('clamps a date at shorter months and leap boundaries', () => {
  expect(shift('2028-02-29', 'year', 1)).toBe('2029-02-28');
  expect(shift('2026-03-31', 'month', -1)).toBe('2026-02-28');
  expect(shift('2026-12-30', 'week', 1)).toBe('2027-01-06');
  expect(calendarDate('2026-02-29', '2026-03-01')).toBe('2026-03-01');
  expect(daysIn('2026-12-16', 'month')).toHaveLength(42);
});
