// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Space } from '../../data';
import VideoViewer from './video';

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

const LINK = 'https://files.example/film.mp4?signature=';
const film = () => document.querySelector('video')!;
const set = (what: object) => {
  for (const [name, value] of Object.entries(what)) Object.defineProperty(film(), name, { configurable: true, writable: true, value });
};
const open = (renew?: () => Promise<string>) =>
  render(<VideoViewer file={{ id: 'f', versionId: 'v', name: 'Film.mp4', mime: 'video/mp4' }} space={{} as Space} url={LINK + 'one'} renew={renew} />);
const breaks = async (code: number) => {
  set({ error: { code } });
  await act(async () => void fireEvent.error(film()));
};
const reaches = (at: number) => {
  set({ readyState: 4, videoWidth: 320, currentTime: at });
  fireEvent.timeUpdate(film());
};

it('takes a film up again where it was when its address runs out', async () => {
  const renew = vi.fn(async () => LINK + 'two');
  open(renew);
  expect(film().playsInline).toBe(true);
  set({ videoWidth: 320 });
  fireEvent.loadedMetadata(film());
  fireEvent.play(film());
  reaches(3120);
  await breaks(2);
  expect(renew).toHaveBeenCalledTimes(1);
  expect(film().src).toBe(LINK + 'two#t=0.001');
  set({ videoWidth: 320 });
  fireEvent.loadedMetadata(film());
  expect(film().currentTime).toBe(3120);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  // And again, later on.
  reaches(3500);
  await breaks(2);
  expect(renew).toHaveBeenCalledTimes(2);
});
it('goes to where the person jumped, and leaves a film they paused standing', async () => {
  open(async () => LINK + 'two');
  set({ videoWidth: 320 });
  fireEvent.loadedMetadata(film());
  set({ currentTime: 900 });
  fireEvent.seeking(film());
  await breaks(2);
  set({ videoWidth: 320 });
  fireEvent.loadedMetadata(film());
  expect(film().currentTime).toBe(900);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
});
it('says a film the browser cannot read is one, and offers it for download', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('x')));
  open(async () => LINK + 'two');
  await breaks(4);
  await breaks(4);
  expect(screen.getByRole('alert').textContent).toContain('This browser could not play the video.');
  expect(screen.getByRole<HTMLAnchorElement>('link', { name: 'Download it' }).download).toBe('Film.mp4');
  expect(film()).toBeNull();
});
it('says that nothing answered, names no address, and tries again when asked', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('failed'))));
  const renew = vi.fn(async () => LINK + 'two');
  open(renew);
  await breaks(4);
  await breaks(4);
  expect(screen.getByRole('alert').textContent).toContain('did not answer');
  expect(document.body.innerHTML).not.toContain('signature');
  await act(async () => void fireEvent.click(screen.getByText('Try again')));
  expect(renew).toHaveBeenCalledTimes(2);
  expect(film().src).toBe(LINK + 'two#t=0.001');
});
it('says so when no new address is given', async () => {
  open(() => Promise.reject(new Error(LINK)));
  await breaks(2);
  expect(screen.getByRole('alert').textContent).toContain('did not answer');
  expect(document.body.innerHTML).not.toContain('signature');
});
it('is no empty box where only the sound can be read', () => {
  open();
  set({ videoWidth: 0 });
  fireEvent.loadedMetadata(film());
  expect(screen.getByText(/finds no picture in the video/)).toBeTruthy();
});
it('says that a film stands still for want of more, and stops saying it when more comes', () => {
  vi.useFakeTimers();
  open();
  set({ videoWidth: 320, readyState: 4 });
  fireEvent.loadedMetadata(film());
  fireEvent.waiting(film());
  act(() => void vi.advanceTimersByTime(14_000));
  expect(screen.queryByText(/slow to answer/)).toBeNull();
  act(() => void vi.advanceTimersByTime(2_000));
  expect(screen.getByText(/slow to answer/)).toBeTruthy();
  expect(screen.getByText('Try again')).toBeTruthy();
  fireEvent.playing(film());
  expect(screen.queryByText(/slow to answer/)).toBeNull();
  vi.useRealTimers();
});
