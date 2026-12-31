// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Space } from '../../data';
import OwnFrame from './frame';
import type { OwnViewer } from './own';

vi.mock('@awesome.me/webawesome/dist/components/skeleton/skeleton.js', () => ({}));
vi.mock('../edit/save', () => ({ useSaveText: () => ({}) }));
vi.mock('../../../api', async (real) => ({ ...(await real<object>()), viewerCode: async () => 'code' }));
beforeEach(() => vi.stubGlobal('fetch', vi.fn(async () => new Response('bytes'))));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LINK = 'https://files.example/film.mp4?signature=';
const viewer = (stream?: boolean) =>
  ({ id: 'i', title: 'Mine', hosts: [], space: { site: { slug: 'home' } }, row: { source_sha256: 'x' }, manifest: { contributes: { viewers: [{ id: 'v', match: ['.mp4'], stream }] } } }) as unknown as OwnViewer;
async function open(stream: boolean | undefined, renew?: () => Promise<string>, size = 60_000_000) {
  render(<OwnFrame viewer={viewer(stream)} file={{ id: 'f', versionId: 'v', name: 'Film.mp4', mime: 'video/mp4' }} space={{} as Space} url={renew ? LINK + 'one' : '/content'} renew={renew} size={size} instead={null} />);
  const frame = document.querySelector('iframe');
  if (!frame) return { frame, told: [], says: async () => {} };
  const told: { type: string; url?: string; file?: Record<string, unknown> }[] = [];
  vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation((message: unknown) => void told.push(message as (typeof told)[number]));
  const says = (type: string) =>
    act(async () => {
      dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, origin: 'null', data: { canopyPlugin: true, type } }));
      await new Promise((r) => setTimeout(r, 10));
    });
  await says('ready');
  return { frame, told, says };
}

it('hands a viewer the bytes unless it plays, and not of a large file', async () => {
  const { told, frame } = await open(undefined, undefined, 5);
  expect(Object.keys(told[0]!.file!).sort()).toEqual(['bytes', 'mime', 'name', 'writable']);
  expect(frame!.srcdoc).not.toContain('media-src');
  cleanup();
  expect((await open(undefined)).frame).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('files over 20 MB');
});
it('hands a player what Canopy holds as a file, whatever its size', async () => {
  const { told, frame } = await open(true);
  expect(Object.keys(told[0]!.file!).sort()).toEqual(['blob', 'mime', 'name', 'writable']);
  expect(frame!.srcdoc).toContain('media-src blob:;');
});
it('hands a player the link to what is kept elsewhere, and a new one when it asks', async () => {
  const renew = vi.fn(async () => LINK + 'two');
  const { told, says, frame } = await open(true, renew);
  expect(fetch).not.toHaveBeenCalled();
  expect(told[0]!.file).toMatchObject({ url: LINK + 'one' });
  expect(frame!.srcdoc).toContain('media-src https://files.example/film.mp4;');
  expect(frame!.srcdoc).not.toContain('signature');
  await says('renew');
  expect(told[1]).toEqual({ type: 'canopy:address', url: LINK + 'two' });
});
it('tells it when there is no new link, and why not to nobody', async () => {
  const { told, says } = await open(true, () => Promise.reject(new Error(LINK)));
  await says('renew');
  expect(told[1]).toEqual({ type: 'canopy:address', url: undefined });
});
it('ends where the file has moved', async () => {
  const { says } = await open(true, async () => 'https://files.example/elsewhere.mp4?signature=two');
  await says('renew');
  expect(screen.getByRole('alert').textContent).toContain('the file has moved');
});
it('is opened again at the version there is now, and not at the one it began with', async () => {
  const shown = (version: string) => <OwnFrame viewer={viewer()} file={{ id: 'f', versionId: version, name: 'Film.mp4', mime: 'video/mp4' }} space={{} as Space} url={'/content/' + version} size={5} instead={null} />;
  const { rerender } = render(shown('one'));
  const says = (type: string) =>
    act(async () => {
      dispatchEvent(new MessageEvent('message', { source: document.querySelector('iframe')!.contentWindow, origin: 'null', data: { canopyPlugin: true, type, data: 'broke' } }));
      await new Promise((r) => setTimeout(r, 10));
    });
  await says('ready');
  rerender(shown('two'));
  await says('error');
  await act(async () => void fireEvent.click(screen.getByText('Try again')));
  await says('ready');
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(['/content/one', '/content/two']);
});
