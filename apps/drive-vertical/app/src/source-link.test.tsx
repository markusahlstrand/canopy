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
it('says why S3 did not sync, and never blames its login for a request that only failed', () => {
  const source = { provider: 'canopy.s3', connectionId: 'c1', account: 'nas.example.com/family', folder: '', canUpload: true, boundAt: '2026-12-10T09:00:00.000Z' };
  const message = 'Canopy may not connect to nas.example.com yet.';
  const synced = '2026-12-10T09:01:00.000Z';
  expect(sourceSyncNote({ source, binding: { status: 'error', lastSyncedAt: synced, lastError: { at: '2026-12-10T10:00:00.000Z', message } } })?.text).toContain(message);
  const failed = sourceSyncNote({ source, binding: { status: 'error', lastSyncedAt: synced, lastError: null } });
  expect(failed).toMatchObject({ failed: true, text: expect.stringContaining('The last request to S3 failed') });
  expect(failed!.text).not.toContain('login');
  expect(sourceSyncNote({ source, binding: { status: 'expired', lastSyncedAt: synced, lastError: null } })?.text).toContain('login needs attention');
});
