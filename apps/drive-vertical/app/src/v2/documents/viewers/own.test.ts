// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { PluginInstall } from '../../../api';
import type { Space } from '../../data';
import { repository } from '../../settings/add-viewer';
import { choices } from '../../settings/viewers';
import { fitting, kindOf, ownViewers, takes } from './own';

const home = { site: { name: 'Home', slug: 'home' } } as Space;
const studio = { site: { name: 'Studio', slug: 'studio' } } as Space;
const install = (id: string, plugin: string, match: string[], more: Partial<PluginInstall> & { kinds?: string[]; caps?: object[] } = {}): PluginInstall => ({
  id, plugin_id: plugin, principal: 'ada', enabled: 1, updated_at: '1', source_sha256: 'x', used_for_json: JSON.stringify(more.kinds ?? []),
  manifest_json: JSON.stringify({ id: plugin, name: plugin, version: '1', capabilities: more.caps ?? [{ kind: 'item:read' }], contributes: { viewers: [{ id: 'v', match }] } }),
  ...more,
});

it('a file’s kind is its extension, or its type where it has none', () => {
  expect(kindOf({ name: 'Lease.PDF', mime: 'x/y' })).toBe('.pdf');
  expect(kindOf({ name: 'api.arazzo.yaml', mime: '' })).toBe('.yaml');
  expect(kindOf({ name: 'scan', mime: 'Image/HEIC; a=b' })).toBe('image/heic');
  expect(kindOf({ name: 'Mr. Smith', mime: 'text/plain' })).toBe('text/plain');
});
it('takes a file by its ending, both endings, its type or its family', () => {
  const file = { name: 'api.arazzo.yaml', mime: 'application/yaml' };
  expect(takes(['.arazzo.yaml'], file)).toBe(true);
  expect(takes(['.yaml'], file)).toBe(true);
  expect(takes(['.asyncapi.yaml'], file)).toBe(false);
  expect(takes(['image/*'], { name: 'a.heic', mime: 'image/heic' })).toBe(true);
  expect(takes(['image/png'], { name: 'a.heic', mime: 'image/heic' })).toBe(false);
});
describe('the viewers one has', () => {
  it('are used in every space, one for everyone only where it is, and the newer of two', () => {
    const viewers = ownViewers([
      { space: home, plugins: [install('1', 'mine', ['.a']), install('2', 'ours', ['.a'], { principal: 'space' }), install('3', 'off', ['.a'], { enabled: 0 }), install('4', 'blind', ['.a'], { caps: [] })] },
      { space: studio, plugins: [install('5', 'mine', ['.a'], { updated_at: '2' })] },
    ]);
    expect(viewers.map((v) => v.id)).toEqual(['5', '2']);
    const file = { name: 'x.a', mime: '' };
    expect(fitting(viewers, file, home).map((v) => v.id)).toEqual(['5', '2']);
    expect(fitting(viewers, file, studio).map((v) => v.id)).toEqual(['5']);
  });
  it('are chosen between only where there is a choice, alike kinds on one line', () => {
    const viewers = ownViewers([{ space: home, plugins: [install('1', 'code', ['.js', '.ts', '.md', '.zzz', 'image/*']), install('2', 'notes', ['.md'], { kinds: ['.md'] })] }]);
    expect(choices(viewers)).toEqual([
      { kinds: ['.js', '.ts'], now: 'text', options: [{ id: 'text', title: 'Text (comes with Canopy)' }, { id: '1', title: 'code' }] },
      { kinds: ['.md'], now: '2', options: [{ id: 'markdown', title: 'Markdown (comes with Canopy)' }, { id: '1', title: 'code' }, { id: '2', title: 'notes' }] },
    ]);
  });
});
it('knows a repository however it is written', () => {
  expect(repository('ada/shed')).toMatchObject({ repo: 'ada/shed' });
  expect(repository('https://github.com/ada/shed.git')).toMatchObject({ repo: 'ada/shed' });
  expect(repository('https://github.com/ada/shed/tree/main/viewers/plan')).toEqual({ repo: 'ada/shed', ref: 'main', path: 'viewers/plan' });
  expect(repository('github.com/ada/shed/blob/v2/plan/canopy.json')).toEqual({ repo: 'ada/shed', ref: 'v2', path: 'plan' });
  expect(repository('shed')).toBeUndefined();
  expect(repository('https://example.com/ada/shed')).toBeUndefined();
});
