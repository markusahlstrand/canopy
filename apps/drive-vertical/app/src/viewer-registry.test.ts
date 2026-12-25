import { expect, it } from 'vitest';
import { FileViewerRegistry } from '@canopy/plugin-sdk/viewer-registry';
class TestViewer extends HTMLElement { file = null; }
it('uses manifest MIME and extension rules, supports removal, and rejects duplicate installs', () => {
  const registry = new FileViewerRegistry();
  const dispose = registry.install({ id: 'test', contributes: { viewers: [{ id: 'test', match: ['.abc', 'application/x-abc'] }] } }, { test: { tagName: 'test-abc-viewer', constructor: TestViewer } });
  expect(registry.resolve({ mime: 'application/x-abc; charset=utf-8', name: 'file' })?.id).toBe('test');
  expect(registry.resolve({ mime: '', name: 'FILE.ABC' })?.id).toBe('test');
  expect(() => registry.install({ id: 'test' }, {})).toThrow('already installed');
  dispose(); dispose();
  expect(registry.resolve({ mime: '', name: 'file.abc' })).toBeNull();
});
it('prefers exact MIME matches over wildcards', () => {
  const registry = new FileViewerRegistry();
  registry.install({ id: 'generic', contributes: { viewers: [{ id: 'all', match: ['image/*'] }] } }, { all: { tagName: 'generic-image-test', constructor: class extends HTMLElement {} } });
  registry.install({ id: 'specific', contributes: { viewers: [{ id: 'png', match: ['image/png'] }] } }, { png: { tagName: 'png-image-test', constructor: class extends HTMLElement {} } });
  expect(registry.resolve({ mime: 'IMAGE/PNG', name: '' })?.pluginId).toBe('specific');
});

it('rejects a colliding batch before defining any of its elements', () => {
  const registry = new FileViewerRegistry();
  const manifest = { id: 'collision', contributes: { viewers: [{ id: 'one', match: ['.one'] }, { id: 'two', match: ['.two'] }] } };
  expect(() => registry.install(manifest, {
    one: { tagName: 'batch-collision-test', constructor: class extends HTMLElement {} },
    two: { tagName: 'batch-collision-test', constructor: class extends HTMLElement {} }
  })).toThrow('definition collision');
  expect(customElements.get('batch-collision-test')).toBeUndefined();
  expect(registry.snapshot()).toBe(0);
});
it('ranks MIME wildcards above renamed file extensions using the core matcher', () => {
  const registry = new FileViewerRegistry();
  registry.install({ id: 'extension', contributes: { viewers: [{ id: 'abc', match: ['.abc'] }] } }, { abc: { tagName: 'rename-abc-viewer', constructor: class extends HTMLElement {} } });
  registry.install({ id: 'images', contributes: { viewers: [{ id: 'images', match: ['image/*'] }] } }, { images: { tagName: 'rename-images-viewer', constructor: class extends HTMLElement {} } });
  expect(registry.resolve({ mime: 'image/png', name: 'photo.abc' })?.pluginId).toBe('images');
  expect(registry.resolve({ mime: '', name: 'photo.abc' })?.pluginId).toBe('extension');
});
