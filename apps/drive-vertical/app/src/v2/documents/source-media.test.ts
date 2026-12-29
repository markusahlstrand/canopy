import { describe, expect, test } from 'vitest';
import { failureOf, playedAs, sourceKind, whereToResume } from './source-media';

test('what a file is goes by its name', () => {
  expect(['G 2026-03-25.mp4', 'a.MOV', 'song.mp3', 'x.y.jpeg', 'Deed.PDF', 'a.mkv', 'notes', '.mp4'].map(sourceKind)).toEqual(['video', 'video', 'audio', 'image', 'pdf', 'other', 'other', 'other']);
});
test('a player is chosen by the type a name stands for', () => {
  expect(['a.MOV', 'a.webm', 'a.m4v', 'a.mp3', 'Deed.pdf', 'page.html', 'drawing.svg'].map(playedAs)).toEqual(['video/quicktime', 'video/webm', 'video/mp4', 'audio/mpeg', undefined, undefined, undefined]);
});
describe('a player that stops', () => {
  const now = { loaded: true, time: 125.4, playing: true, rate: 1.5 };
  test('goes on where it was', () => {
    expect(whereToResume(now)).toEqual({ time: 125.4, playing: true, rate: 1.5 });
    expect(whereToResume(now, 63)).not.toBeNull();
  });
  test('is given up on when it never started, or stops at the same place again', () => {
    expect(whereToResume({ ...now, loaded: false })).toBeNull();
    expect(whereToResume(now, 125.2)).toBeNull();
  });
});
test('says why, and whether trying again can help', () => {
  expect(failureOf(null)).toMatchObject({ at: 'browser', why: expect.stringContaining('Download it') });
  expect(failureOf({ status: 404, code: 'not_found' })).toMatchObject({ again: false, why: expect.stringContaining('not switched on') });
  expect(failureOf({ status: 404, code: 'not_found', reason: 'source_item_gone' }).why).toContain('no longer where it was');
  expect(failureOf({ status: 409, reason: 'source_presign_unsupported', detail: 'The file could not be opened.' }).why).toContain('Connect it again');
  expect(failureOf({ status: 409, detail: 'This file is not in your storage yet. Try again in a while.' }).why).toContain('not in your storage yet');
  expect(failureOf({ status: 503, detail: 'internal words' }).why).toBe('Your storage could not be reached. Try again.');
});
