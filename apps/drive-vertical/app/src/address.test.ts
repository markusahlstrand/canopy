import { expect, it } from 'vitest';
import { current } from './address';

const at = (path: string) => current(new URL(path, 'https://canopy.example'));

it('leads an address under /v2 to the root', () => {
  expect(at('/v2')).toBe('/');
  expect(at('/v2/')).toBe('/');
  expect(at('/v2/documents?space=home&file=a#x')).toBe('/documents?space=home&file=a#x');
  expect(at('/v2//elsewhere.example/a')).toBe('/elsewhere.example/a');
  expect(at('/v2x')).toBe('/v2x');
});
it.each(['', 'v1', 'v1/'])('leads a link of the first version (/%s) to the document, folder or space it names', (root) => {
  expect(at(`/${root}?site=home&file=a%20b`)).toBe('/documents?space=home&file=a+b');
  expect(at(`/${root}?site=home&folder=plans`)).toBe('/documents?space=home&folder=plans');
  expect(at(`/${root}?site=home&view=trash`)).toBe('/documents?space=home&folder=root');
  expect(at(`/${root}?site=home&path=Papers`)).toBe('/documents?space=home&folder=root');
  expect(at(`/${root}?site=home`)).toBe('/documents?space=home&folder=root');
  expect(at(`/${root}?site=home&settings=source`)).toBe('/settings/spaces/home');
  expect(at(`/${root}?settings=source`)).toBe('/settings/spaces');
  expect(at(`/${root}?file=a`)).toBe('/documents');
  expect(at(`/${root}?path=Papers`)).toBe('/documents');
  expect(at(`/${root}`)).toBe('/');
  expect(at(`/${root}?invite=secret&site=home`)).toBe('/?invite=secret&site=home');
});
it('leaves every other address as it is', () => {
  for (const path of ['/', '/?invite=secret&site=home', '/?claim=secret', '/?doc=a&in=home', '/documents?space=home', '/v10?site=home', '/inbox#connection-github'])
    expect(at(path)).toBe(path);
});
