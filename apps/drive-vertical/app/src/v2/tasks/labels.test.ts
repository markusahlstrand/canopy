import { expect, it } from 'vitest';
import { labelsUsed } from './labels';

it('joins one label spelled differently across spaces, under its most used spelling', () => {
  const projects = [{ labels: ['House', 'paint'] }, { labels: ['house'] }, { labels: ['house', 'Åland'] }, { labels: [] }, {}];
  expect(labelsUsed(projects)).toEqual([
    { key: 'house', name: 'house', count: 3 },
    { key: 'åland', name: 'Åland', count: 1 },
    { key: 'paint', name: 'paint', count: 1 },
  ]);
});
