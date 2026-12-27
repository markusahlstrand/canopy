import { expect, test } from 'vitest';
import { readTask, withTask } from './open';

test('the task is in the address by its ids, beside what is there already', () => {
  const href = withTask('/tasks/board?space=home#x', { space: 'home', taskId: '01T' });
  expect(href).toBe('/tasks/board?space=home&t=01T&ts=home#x');
  expect(readTask(new URL(href, 'http://a').searchParams)).toEqual({ space: 'home', taskId: '01T' });
  expect(withTask(href, null)).toBe('/tasks/board?space=home#x');
  expect(readTask(new URLSearchParams('t=01T'))).toBeNull();
});
