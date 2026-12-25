import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { THEMES } from './themes';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const page = read('../../index.html');
// What the opening page names a value, and the theme's own name for it.
const names = {
  page: 'wa-color-surface-default',
  side: 'wa-color-surface-lowered',
  line: 'wa-color-surface-border',
  bone: 'wa-color-neutral-fill-normal',
  mark: 'canopy-wordmark',
  head: 'canopy-masthead',
};
const valuesOf = (css: string, name: string) => [...css.matchAll(new RegExp(`--${name}: (#[0-9a-f]+);`, 'g'))].map((m) => m[1]);

describe('the page before its styles arrive', () => {
  for (const theme of THEMES) {
    it(`draws ${theme.name} in its own colours and heading font`, () => {
      const css = read(theme.id === 'canopy' ? './canopy-theme.css' : `./themes/${theme.id}.css`);
      const prefix = theme.id === 'canopy' ? '' : '.theme-' + theme.id;
      const looks = 'darkOnly' in theme ? [prefix + '.wa-dark'] : [prefix, prefix + '.wa-dark'];
      looks.forEach((selector, i) => {
        const rule = page.split('\n').find((l) => l.trim().startsWith(`${selector} .boot {`.trim()) && l.includes('--page'));
        for (const [short, name] of Object.entries(names)) {
          expect(valuesOf(rule!, short), selector + ' ' + name).toEqual([valuesOf(css, name)[i]]);
        }
      });
      const font = /--wa-font-family-heading: (.+);/.exec(css)![1]!;
      const own = page.split('\n').filter((l) => l.includes('boot-brand {') && (prefix && page.includes(prefix + ' .boot-brand') ? l.includes(prefix) : !l.includes('.theme-')));
      expect(own.some((l) => l.includes(font))).toBe(true);
    });
  }
});

it('is one app on a home screen, whatever page it was added from', () => {
  expect(page).toContain('<link rel="manifest" href="/manifest.json" />');
  const app = JSON.parse(read('../../public/manifest.json')) as { id: string; scope: string; start_url: string; display: string; icons: { src: string; sizes: string }[] };
  expect(app).toMatchObject({ id: '/', scope: '/', start_url: '/', display: 'standalone' });
  for (const { src, sizes } of app.icons) {
    // A PNG says its width and height right after its header.
    const png = readFileSync(new URL('../../public' + src, import.meta.url));
    expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`).toBe(sizes);
  }
});
