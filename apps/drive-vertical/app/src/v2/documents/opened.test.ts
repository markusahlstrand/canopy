// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { noteOpened, readOpened } from './opened';

beforeEach(() => localStorage.clear());

it('keeps the newest first, each document once, for each person', () => {
  noteOpened('ada', 'home', 'a', 1);
  noteOpened('ada', 'home', 'b', 2);
  noteOpened('ada', 'studio', 'a', 3);
  noteOpened('ada', 'home', 'a', 4);
  noteOpened('bo', 'home', 'c', 5);
  expect(readOpened('ada').map((o) => [o.space, o.fileId, o.at])).toEqual([['home', 'a', 4], ['studio', 'a', 3], ['home', 'b', 2]]);
  expect(readOpened('bo')).toHaveLength(1);
  expect(readOpened(undefined)).toEqual([]);
});
it('keeps only so many, and reads nothing from what is not a list of them', () => {
  for (let i = 0; i < 30; i++) noteOpened('ada', 'home', 'f' + i, i);
  expect(readOpened('ada')).toHaveLength(12);
  expect(readOpened('ada')[0]!.fileId).toBe('f29');
  localStorage.setItem(JSON.stringify(['canopy.v2.opened', 'ada']), '{"a":1}');
  expect(readOpened('ada')).toEqual([]);
  localStorage.setItem(JSON.stringify(['canopy.v2.opened', 'ada']), 'not json');
  expect(readOpened('ada')).toEqual([]);
});
