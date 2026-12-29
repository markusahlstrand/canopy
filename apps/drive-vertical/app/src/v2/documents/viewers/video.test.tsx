// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Space } from '../../data';
import type { Place } from '../source-media';
import { Player, VideoViewer } from './video';

vi.mock('@awesome.me/webawesome/dist/components/skeleton/skeleton.js', () => ({}));
beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockReturnValue();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const KEPT = '/api/files/f/versions/v/content?site=home';
const OPEN = '/api/files/f/open?site=home&round=0';
const film = () => document.querySelector('video')!;
const set = (what: object) => {
  for (const [name, value] of Object.entries(what)) Object.defineProperty(film(), name, { configurable: true, writable: true, value });
};
const open = () => render(<VideoViewer file={{ id: 'f', versionId: 'v', name: 'Film.mp4', mime: 'video/mp4' }} space={{} as Space} url={KEPT} />);
const breaks = () => act(async () => void fireEvent.error(film()));
const reaches = (at: number) => {
  set({ readyState: 4, videoWidth: 320, currentTime: at });
  fireEvent.loadedMetadata(film());
};

it('takes a film up again where it was, from the same address, when the line drops', async () => {
  open();
  expect(film().playsInline).toBe(true);
  expect(film().getAttribute('src')).toBe(KEPT + '#t=0.001');
  reaches(3120);
  set({ paused: false, playbackRate: 1.5 });
  await breaks();
  expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
  expect(film().getAttribute('src')).toBe(KEPT + '#t=0.001');
  set({ currentTime: 0 });
  fireEvent.loadedMetadata(film());
  expect([film().currentTime, film().playbackRate]).toEqual([3120, 1.5]);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
});
it('asks for another link to the storage, and leaves a film that was paused standing', async () => {
  const failed = vi.fn();
  const place = { current: undefined as Place | undefined };
  render(<Player as="video" name="Film.webm" url={OPEN} linked place={place} failed={failed} download="/d" />);
  reaches(900);
  set({ paused: true });
  await breaks();
  expect(film().getAttribute('src')).toBe(OPEN + '&link=1#t=0.001');
  set({ currentTime: 0 });
  fireEvent.loadedMetadata(film());
  expect(film().currentTime).toBe(900);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  // Twice at one place: no link will help, and a new try begins there.
  await breaks();
  expect(failed).toHaveBeenCalledTimes(1);
  expect(place.current).toMatchObject({ time: 900 });
});
it('says a film the browser cannot read is one, and offers it for download', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('x')));
  open();
  await breaks();
  expect(screen.getByRole('alert').textContent).toContain('Your browser could not show this file.');
  expect(screen.getByRole<HTMLAnchorElement>('link', { name: 'Download' }).download).toBe('Film.mp4');
  expect(film()).toBeNull();
});
it('says that a film could not be fetched, and goes on from its place when tried again', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('failed'))));
  open();
  reaches(60);
  await breaks();
  await breaks();
  expect(screen.getByRole('alert').textContent).toContain('could not be fetched');
  await act(async () => void fireEvent.click(screen.getByText('Try again')));
  reaches(0);
  expect(film().currentTime).toBe(60);
});
it('does not wait long to hear why a film failed', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn((_: string, { signal }: RequestInit) => new Promise((_, refuse) => signal!.addEventListener('abort', () => refuse(signal!.reason)))));
  open();
  await breaks();
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
  expect(screen.getByText('Try again')).toBeTruthy();
  vi.useRealTimers();
});
it('is no empty box where only the sound can be read', () => {
  open();
  set({ videoWidth: 0 });
  fireEvent.loadedMetadata(film());
  expect(screen.getByText(/finds no picture in this film/)).toBeTruthy();
});
it('says that a film stands still for want of more, and stops saying it when more comes', () => {
  vi.useFakeTimers();
  open();
  expect(screen.getByText('Loading video…')).toBeTruthy();
  reaches(10);
  expect(screen.queryByText('Loading video…')).toBeNull();
  fireEvent.waiting(film());
  act(() => void vi.advanceTimersByTime(14_000));
  expect(screen.queryByText(/slow to answer/)).toBeNull();
  act(() => void vi.advanceTimersByTime(2_000));
  expect(screen.getByText(/slow to answer/)).toBeTruthy();
  fireEvent.playing(film());
  expect(screen.queryByText(/slow to answer/)).toBeNull();
  vi.useRealTimers();
});
