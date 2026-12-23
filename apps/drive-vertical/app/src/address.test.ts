import { expect, it } from 'vitest';
import { current, isV1 } from './address';

const at = (path: string) => current(new URL(path, 'https://canopy.example'));

it('leads an address under /v2 to the root', () => {
  expect(at('/v2')).toBe('/');
  expect(at('/v2/')).toBe('/');
  expect(at('/v2/documents?space=home&file=a#x')).toBe('/documents?space=home&file=a#x');
  expect(at('/v2//elsewhere.example/a')).toBe('/elsewhere.example/a');
  expect(at('/v2x')).toBe('/v2x');
});
it('leads a link copied in version 1 to the document, folder or space it names', () => {
  expect(at('/?site=home&file=a%20b')).toBe('/documents?space=home&file=a+b');
  expect(at('/?site=home&folder=plans')).toBe('/documents?space=home&folder=plans');
  expect(at('/?site=home&view=trash')).toBe('/documents?space=home&folder=root');
  expect(at('/?site=home')).toBe('/documents?space=home&folder=root');
  expect(at('/?site=home&settings=source')).toBe('/settings/spaces/home');
});
it('leaves to version 1 what only it can open', () => {
  expect(at('/?invite=secret&site=home')).toBe('/v1?invite=secret&site=home');
  expect(at('/?claim=secret')).toBe('/v1?claim=secret');
  expect(at('/?site=home&path=Papers')).toBe('/v1?site=home&path=Papers');
  expect(at('/?file=a')).toBe('/v1?file=a');
  expect(at('/?settings=source')).toBe('/v1?settings=source');
});
it('leaves every other address as it is', () => {
  for (const path of ['/', '/?doc=a&in=home', '/documents?space=home', '/v1?site=home&file=a', '/inbox#connection-github'])
    expect(at(path)).toBe(path);
  expect([isV1('/v1'), isV1('/v1/'), isV1('/v10'), isV1('/')]).toEqual([true, true, false, false]);
});
