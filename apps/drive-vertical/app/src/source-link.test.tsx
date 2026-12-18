import { afterEach, expect, it } from 'vitest';
import { sourceLabel, sourceSyncNote } from './source-notes';
import { forgetSourceLink, linkedToSource, spaceSourceLink } from './space-navigation';

afterEach(() => window.history.replaceState(null, '', '/'));

it('a link to a space’s source names the space and nothing of the page it was made on', () => {
  window.history.replaceState(null, '', '/v2/connections?file=f1#connection-github');
  const url = new URL(spaceSourceLink('studio'));
  expect(url.pathname + url.search + url.hash).toBe('/?site=studio&settings=source');
});
it('asks for the settings once, and leaves the rest of the address', () => {
  window.history.replaceState(null, '', '/?site=studio&settings=source');
  expect(linkedToSource()).toBe(true);
  forgetSourceLink();
  expect(window.location.search).toBe('?site=studio');
  expect(linkedToSource()).toBe(false);
});
it('names every source a space can have', () => {
  expect(['canopy.a3doc', 'canopy.qonto', 'canopy.s3', 'canopy.synology', 'canopy.github'].map(sourceLabel)).toEqual(['a3doc', 'Qonto', 'S3', 'Synology NAS', 'GitHub repository']);
  expect(sourceSyncNote({ source: null, binding: null })).toBeNull();
});
