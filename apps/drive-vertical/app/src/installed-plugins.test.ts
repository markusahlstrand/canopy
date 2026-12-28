import { expect, it } from 'vitest';
import { pluginManifest } from './installed-plugins';
import { mediaSource, pluginDocument } from './sandbox-document';
import type { PluginInstall } from './api';
const plugin = (id: string, principal: string, enabled = 1): PluginInstall => ({id, principal, enabled, plugin_id: 'markdown', source: '', updated_at: 'revision', manifest_json: JSON.stringify({id:'markdown',name:'Markdown',version:'1', capabilities:[{kind:'item:read'}],contributes:{viewers:[{id:'md',match:['.md','text/markdown']}]}})});
it('restricts iframe resources to validated declared HTTPS hosts', () => {
  const document = pluginDocument(['esm.sh', 'bad\"; script-src *']);
  expect(document).toContain("default-src 'none'");
  expect(document).toContain('https://esm.sh');
  expect(document).not.toContain('bad');
  expect(pluginDocument()).toContain("connect-src 'none'");
});
it('keeps a damaged install visible for repair without registering its contributions', () => {
  const damaged = { ...plugin('damaged', 'user'), manifest_json: '{broken' };
  expect(pluginManifest(damaged).invalid).toBe(true);
  expect(pluginManifest(damaged).contributes).toEqual({});
});
it('treats malformed nested capabilities and contributions as damaged installs', () => {
  const original = plugin('broken', 'user');
  const manifest = JSON.parse(original.manifest_json);
  for (const broken of [
    { ...manifest, capabilities: [{ kind: 'net:fetch', hosts: 'example.com' }] },
    { ...manifest, contributes: { viewers: [{ match: ['.md'] }] } },
    { ...manifest, contributes: { detailView: { title: 'App' } } },
  ]) {
    const row = { ...original, manifest_json: JSON.stringify(broken) };
    expect(pluginManifest(row).invalid).toBe(true);
  }
});
it('preserves legacy installs whose manifest predates id and version fields', () => {
  const legacy = { ...plugin('legacy', 'user'), manifest_json: JSON.stringify({ name: 'Legacy viewer', capabilities: [{ kind: 'item:read' }], contributes: { viewers: [{ id: 'md', match: ['.md'] }] } }) };
  expect(pluginManifest(legacy).name).toBe('Legacy viewer');
  expect(pluginManifest(legacy).invalid).toBeUndefined();
});
it('reuses parsed manifests until a row changes', () => {
  const row = plugin('mine', 'user');
  const first = pluginManifest(row);
  expect(pluginManifest(row)).toBe(first);
  row.manifest_json = JSON.stringify({ ...first, name: 'Updated viewer' });
  expect(pluginManifest(row).name).toBe('Updated viewer');
});
it('lets a frame play from the one file it is given, and only a frame that plays', () => {
  expect(pluginDocument(['esm.sh'])).not.toContain('media-src');
  expect(pluginDocument([], mediaSource())).toContain('; media-src blob:; ');
  expect(mediaSource('https://files.example/bucket/Film%20one.mp4?X-Signature=abc')).toBe('https://files.example/bucket/Film%20one.mp4');
  expect(mediaSource('https://files.example/a;b,"c.mp4')).toBe('https://files.example/a%3Bb%2C%22c.mp4');
  expect(pluginDocument([], mediaSource('https://files.example/film.mp4?X-Signature=abc'))).not.toContain('abc');
  expect(() => mediaSource('data:video/mp4,x')).toThrow();
});
